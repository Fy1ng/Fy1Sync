import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import net from 'node:net'
import path from 'node:path'
import {
  computeRuntimeFingerprint,
  physicalFs as fs,
  readPhysicalAsarEmbeddedFile,
  verifyPhysicalAsarMetadata,
} from './coreUpdateContainer'
import { compareAppVersions, isUpdateVersion } from './updateVersion'
import { UPDATE_LIMITS, type CoreUpdateFileDigest } from './onlineUpdateContracts'

export type CoreSlotId = 'a' | 'b'

export const FY1SYNC_NSIS_APP_GUID = '2d8533e3-bfed-52dc-b8ab-ea931a696833'
export const FY1SYNC_NSIS_INSTALL_REG_KEY = `HKCU\\Software\\${FY1SYNC_NSIS_APP_GUID}`
export const FY1SYNC_NSIS_UNINSTALL_REG_KEY = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${FY1SYNC_NSIS_APP_GUID}`

const HASH64_RE = /^[a-f0-9]{64}$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAX_FAILED_CORE_ENTRIES = 32
const MAX_STATE_FILE_BYTES = 16 * 1024
const MAX_MUTEX_WAIT_MS = 5_000
const MUTEX_RETRY_MS = 15

export interface CoreSlotFileHashes {
  asarSha256: string
  asarBytes: number
  networkRuntimeSha256: string
  networkRuntimeBytes: number
}

export interface CoreSlotReceipt extends CoreSlotFileHashes {
  schemaVersion: 1
  slot: CoreSlotId
  version: string
  committed: boolean
}

export interface CommittedCoreSlotState {
  schemaVersion: 1
  phase: 'committed'
  activeSlot: CoreSlotId
  version: string
  asarSha256: string
  asarBytes: number
  networkRuntimeSha256: string
  networkRuntimeBytes: number
  lastCommittedTxId?: string
}

export interface VerifyingCoreSlotState {
  schemaVersion: 1
  phase: 'verifying'
  txId: string
  activeSlot: CoreSlotId
  previousSlot: CoreSlotId
  targetVersion: string
  previousVersion: string
  coreSha256: string
  target: CoreSlotFileHashes
  previous: CoreSlotFileHashes
  activeAttempt: { bootId: string; userDataHash: string } | null
  outcome: 'clean-close' | 'handoff' | null
  handoffUserDataHash: string | null
  handoffCount: number
  failedAttempts: number
}

export type CoreSlotState = CommittedCoreSlotState | VerifyingCoreSlotState

export interface FailedCoreVersionRecord {
  version: string
  coreSha256: string
  txId: string
  status: 'failed' | 'rolled-back'
  reason: string
  recordedAt: number
}

export interface FailedCoreVersionsFile {
  schemaVersion: 1
  entries: FailedCoreVersionRecord[]
}

export interface CoreLeaseHandle {
  release(): void
}

export interface CoreLockProvider {
  tryAcquireExclusive(name: string): CoreLeaseHandle | null
  listActiveNames(prefix: string): string[]
  sleepSync(ms: number): void
}

export class CoreLockTimeoutError extends Error {
  constructor(message = '无法获取安装目录更新锁，请稍后重试') {
    super(message)
    this.name = 'CoreLockTimeoutError'
  }
}

export class CoreSlotBusyError extends Error {
  constructor(public readonly slot: CoreSlotId, message = '检测到其他窗口正在使用备用更新槽位，请先关闭其他 Fy1Sync 窗口后再重试') {
    super(message)
    this.name = 'CoreSlotBusyError'
  }
}

/** Runs `fn` with Electron's virtual ASAR fs disabled so `.asar` files are treated as physical files. */
export function withNoAsar<T>(fn: () => T): T {
  const proc = process as NodeJS.Process & { noAsar?: boolean }
  const previous = proc.noAsar
  proc.noAsar = true
  try {
    return fn()
  } finally {
    proc.noAsar = previous
  }
}

const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4))

function sleepSyncDefault(ms: number): void {
  if (ms <= 0) return
  try {
    Atomics.wait(SLEEP_BUFFER, 0, 0, ms)
  } catch {
    const end = Date.now() + ms
    while (Date.now() < end) { /* Busy fallback when Atomics.wait is unavailable. */ }
  }
}

/**
 * Default Windows kernel-owned Named Pipe lock & lease provider.
 * `net.createServer().listen({ path: '\\\\.\\pipe\\...', exclusive: true })` calls
 * `CreateNamedPipeW(FILE_FLAG_FIRST_PIPE_INSTANCE)` synchronously, sets `server.listening`
 * synchronously, releases synchronously on `server.close()`, and is automatically destroyed
 * by the Windows kernel upon process crash, termination, or power loss.
 */
export function createWindowsPipeLockProvider(): CoreLockProvider {
  return {
    tryAcquireExclusive(name: string): CoreLeaseHandle | null {
      const pipePath = `\\\\.\\pipe\\${name}`
      const server = net.createServer()
      server.on('error', () => { /* Contended pipe emits async EADDRINUSE after sync check. */ })
      try {
        server.listen({ path: pipePath, exclusive: true })
      } catch {
        try { server.close() } catch { /* Ignore cleanup error. */ }
        return null
      }
      if (!server.listening) {
        try { server.close() } catch { /* Ignore cleanup error. */ }
        return null
      }
      server.unref()
      let released = false
      return {
        release() {
          if (released) return
          released = true
          try { server.close() } catch { /* Ignore double close. */ }
        },
      }
    },
    listActiveNames(prefix: string): string[] {
      try {
        return fs.readdirSync('\\\\.\\pipe\\').filter(entry => entry.startsWith(prefix))
      } catch {
        return []
      }
    },
    sleepSync: sleepSyncDefault,
  }
}

/** Deterministic in-memory lock provider for unit tests and non-Windows environments. */
export function createMemoryLockProvider(): CoreLockProvider & { active: Set<string> } {
  const active = new Set<string>()
  return {
    active,
    tryAcquireExclusive(name: string): CoreLeaseHandle | null {
      if (active.has(name)) return null
      active.add(name)
      let released = false
      return {
        release() {
          if (released) return
          released = true
          active.delete(name)
        },
      }
    },
    listActiveNames(prefix: string): string[] {
      return [...active].filter(name => name.startsWith(prefix))
    },
    sleepSync() {},
  }
}

const defaultLockProvider: CoreLockProvider = process.platform === 'win32'
  ? createWindowsPipeLockProvider()
  : createMemoryLockProvider()

export function normalizeInstallDir(dir: string): string {
  return path.resolve(dir).replace(/[\\/]+$/, '')
}

/**
 * Resolves a stable physical identity for a directory so long paths, Windows 8.3 short paths
 * (e.g. `PROGRA~1` vs `Program Files`), and casing variants share the exact same Named Pipe lock key.
 */
function canonicalDirectoryIdentity(dir: string): string {
  const normalized = normalizeInstallDir(dir)
  try {
    return withNoAsar(() => {
      const canonical = fs.realpathSync.native(normalized)
      const stat = fs.statSync(canonical, { bigint: true })
      if (stat.isDirectory() && stat.dev > 0n && stat.ino > 0n) {
        return `id:${stat.dev.toString(16)}:${stat.ino.toString(16)}`
      }
      return `path:${canonical.replace(/[\\/]+$/, '').toLowerCase()}`
    })
  } catch {
    return `path:${normalized.toLowerCase()}`
  }
}

export function installKeyHash(installDir: string): string {
  return createHash('sha256').update(canonicalDirectoryIdentity(installDir), 'utf8').digest('hex').slice(0, 24)
}

export function userDataKeyHash(userDataDir: string): string {
  return createHash('sha256').update(canonicalDirectoryIdentity(userDataDir), 'utf8').digest('hex').slice(0, 24)
}

function txMutexName(installDir: string): string {
  return `fy1sync-core-tx-${installKeyHash(installDir)}`
}

function slotLeasePrefix(installDir: string, slot: CoreSlotId): string {
  return `fy1sync-core-slot-${installKeyHash(installDir)}-${slot}-`
}

function attemptLeaseName(installDir: string, bootId: string): string {
  return `fy1sync-core-attempt-${installKeyHash(installDir)}-${bootId}`
}

export function withInstallMutex<T>(
  installDir: string,
  fn: () => T,
  provider: CoreLockProvider = defaultLockProvider,
  timeoutMs = MAX_MUTEX_WAIT_MS,
): T {
  const name = txMutexName(installDir)
  const deadline = Date.now() + Math.max(0, timeoutMs)
  let handle: CoreLeaseHandle | null = null
  for (;;) {
    handle = provider.tryAcquireExclusive(name)
    if (handle) break
    if (Date.now() >= deadline) throw new CoreLockTimeoutError()
    provider.sleepSync(MUTEX_RETRY_MS)
  }
  try {
    return fn()
  } finally {
    handle.release()
  }
}

export function acquireSlotLease(
  installDir: string,
  slot: CoreSlotId,
  bootId: string,
  provider: CoreLockProvider = defaultLockProvider,
): CoreLeaseHandle {
  const lease = provider.tryAcquireExclusive(`${slotLeasePrefix(installDir, slot)}${bootId}`)
  if (!lease) throw new Error('无法登记核心槽位占用租约')
  return lease
}

export function isSlotOccupied(
  installDir: string,
  slot: CoreSlotId,
  provider: CoreLockProvider = defaultLockProvider,
): boolean {
  return provider.listActiveNames(slotLeasePrefix(installDir, slot)).length > 0
}

export function acquireAttemptLease(
  installDir: string,
  bootId: string,
  provider: CoreLockProvider = defaultLockProvider,
): CoreLeaseHandle {
  const lease = provider.tryAcquireExclusive(attemptLeaseName(installDir, bootId))
  if (!lease) throw new Error('无法登记更新验证会话租约')
  return lease
}

export function isAttemptAlive(
  installDir: string,
  bootId: string,
  provider: CoreLockProvider = defaultLockProvider,
): boolean {
  const expected = attemptLeaseName(installDir, bootId)
  return provider.listActiveNames(expected).includes(expected)
}

export function otherSlot(slot: CoreSlotId): CoreSlotId {
  return slot === 'a' ? 'b' : 'a'
}

export function coreRootDir(installDir: string): string {
  return path.join(normalizeInstallDir(installDir), 'resources', 'core')
}

export function coreSlotDir(installDir: string, slot: CoreSlotId): string {
  return path.join(coreRootDir(installDir), slot)
}

export function coreSlotReceiptPath(installDir: string, slot: CoreSlotId): string {
  return path.join(coreSlotDir(installDir, slot), 'slot.json')
}

export function coreStatePath(installDir: string): string {
  return path.join(coreRootDir(installDir), 'state.json')
}

export function coreFailedVersionsPath(installDir: string): string {
  return path.join(coreRootDir(installDir), 'failed-versions.json')
}

export function coreCatalogWatermarkPath(installDir: string): string {
  return path.join(coreRootDir(installDir), 'catalog-watermark.json')
}

function isMacSystemRootLinkSync(cursor: string, index: number): boolean {
  if (process.platform !== 'darwin' || index !== 0 || !['/var', '/tmp', '/etc'].includes(cursor)) return false
  const target = `/private${cursor}`
  try {
    const link = fs.readlinkSync(cursor)
    if (link !== target && link !== target.slice(1)) return false
    const parent = fs.lstatSync('/private')
    if (!parent.isDirectory() || parent.isSymbolicLink()) return false
    const info = fs.lstatSync(target)
    return info.isDirectory() && !info.isSymbolicLink()
  } catch {
    return false
  }
}

/** Verifies every existing path segment from drive root down to `target` has no symlinks or junctions. */
export function assertRegularPhysicalPath(target: string, expectDirectory: boolean): void {
  withNoAsar(() => {
    const resolved = path.resolve(target)
    const parsed = path.parse(resolved)
    const segments = resolved.slice(parsed.root.length).split(path.sep).filter(Boolean)
    let cursor = parsed.root
    for (let index = 0; index < segments.length; index++) {
      cursor = path.join(cursor, segments[index]!)
      const info = fs.lstatSync(cursor)
      const needsDir = index < segments.length - 1 || expectDirectory
      if (info.isSymbolicLink() && needsDir && isMacSystemRootLinkSync(cursor, index)) {
        cursor = `/private${cursor}`
        continue
      }
      if (info.isSymbolicLink() || (needsDir ? !info.isDirectory() : !info.isFile())) {
        throw new Error(`路径不安全或包含符号链接/目录联接: ${cursor}`)
      }
      if (!needsDir && info.nlink !== 1) {
        throw new Error(`文件硬链接数异常: ${cursor}`)
      }
    }
  })
}

/** Validates that `target` stays strictly inside `root` using physical filesystem APIs (safe for `.asar` paths in Electron). */
export function containedPhysicalPath(root: string, target: string): string {
  const base = path.resolve(root)
  const resolved = path.resolve(target)
  const relative = path.relative(base, resolved)
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error('核心更新路径越界')
  }
  const baseInfo = fs.lstatSync(base)
  if (baseInfo.isSymbolicLink() || !baseInfo.isDirectory()) {
    throw new Error('核心更新根目录无效')
  }
  const baseReal = fs.realpathSync(base)
  let cursor = base
  for (const component of relative.split(path.sep)) {
    cursor = path.join(cursor, component)
    try {
      const info = fs.lstatSync(cursor)
      if (info.isSymbolicLink()) throw new Error('核心更新路径不允许符号链接')
      const physical = path.relative(baseReal, fs.realpathSync(cursor))
      if (!physical || physical === '..' || physical.startsWith(`..${path.sep}`) || path.isAbsolute(physical)) {
        throw new Error('核心更新物理路径越界')
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') break
      throw error
    }
  }
  return resolved
}

export function hashPhysicalFileSync(filePath: string, maxBytes: number): CoreUpdateFileDigest {
  return withNoAsar(() => {
    assertRegularPhysicalPath(filePath, false)
    const fd = fs.openSync(filePath, 'r')
    try {
      const before = fs.fstatSync(fd)
      if (!before.isFile() || before.size < 1 || before.size > maxBytes || before.nlink !== 1) {
        throw new Error(`文件大小或属性异常: ${filePath}`)
      }
      const hash = createHash('sha256')
      const buffer = Buffer.alloc(128 * 1024)
      let total = 0
      for (;;) {
        const read = fs.readSync(fd, buffer, 0, buffer.length, total)
        if (read <= 0) break
        total += read
        if (total > maxBytes || total > before.size) throw new Error(`文件在读取期间发生变化: ${filePath}`)
        hash.update(buffer.subarray(0, read))
      }
      const after = fs.fstatSync(fd)
      if (total !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
        throw new Error(`文件在校验期间发生变化: ${filePath}`)
      }
      return { sha256: hash.digest('hex'), bytes: total }
    } finally {
      fs.closeSync(fd)
    }
  })
}

export function writeFileAtomicSync(targetPath: string, bytes: Uint8Array): void {
  withNoAsar(() => {
    const dir = path.dirname(targetPath)
    fs.mkdirSync(dir, { recursive: true })
    assertRegularPhysicalPath(dir, true)
    if (fs.existsSync(targetPath)) assertRegularPhysicalPath(targetPath, false)
    const tmp = path.join(dir, `.${path.basename(targetPath)}-${randomUUID()}.tmp`)
    let fd: number | null = null
    try {
      fd = fs.openSync(tmp, 'wx', 0o600)
      let offset = 0
      while (offset < bytes.byteLength) {
        const written = fs.writeSync(fd, bytes, offset, bytes.byteLength - offset)
        if (written <= 0) throw new Error('原子写入失败')
        offset += written
      }
      fs.fsyncSync(fd)
      fs.closeSync(fd)
      fd = null
      fs.renameSync(tmp, targetPath)
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd) } catch { /* Ignore close error. */ }
      }
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp) } catch { /* Ignore temp cleanup error. */ }
    }
  })
}

export function writeJsonAtomicSync(targetPath: string, value: unknown): void {
  writeFileAtomicSync(targetPath, Buffer.from(`${JSON.stringify(value, null, 2)}\n`, 'utf8'))
}

export function readJsonBoundedSync(targetPath: string, maxBytes: number): unknown {
  return withNoAsar(() => {
    if (!fs.existsSync(targetPath)) return undefined
    assertRegularPhysicalPath(targetPath, false)
    const stat = fs.statSync(targetPath)
    if (stat.size < 2 || stat.size > maxBytes) throw new Error('状态文件大小异常')
    return JSON.parse(fs.readFileSync(targetPath, 'utf8')) as unknown
  })
}

function copyPhysicalFileAtomicSync(sourcePath: string, destPath: string, expected: CoreUpdateFileDigest): void {
  withNoAsar(() => {
    assertRegularPhysicalPath(sourcePath, false)
    const dir = path.dirname(destPath)
    fs.mkdirSync(dir, { recursive: true })
    assertRegularPhysicalPath(dir, true)
    if (fs.existsSync(destPath)) assertRegularPhysicalPath(destPath, false)
    const tmp = path.join(dir, `.${path.basename(destPath)}-${randomUUID()}.tmp`)
    let srcFd: number | null = null
    let dstFd: number | null = null
    try {
      srcFd = fs.openSync(sourcePath, 'r')
      const srcStat = fs.fstatSync(srcFd)
      if (!srcStat.isFile() || srcStat.size !== expected.bytes || srcStat.nlink !== 1) {
        throw new Error('暂存源文件大小或属性与签名不符')
      }
      dstFd = fs.openSync(tmp, 'wx', 0o600)
      const hash = createHash('sha256')
      const buffer = Buffer.alloc(128 * 1024)
      let total = 0
      for (;;) {
        const read = fs.readSync(srcFd, buffer, 0, buffer.length, total)
        if (read <= 0) break
        total += read
        if (total > expected.bytes) throw new Error('暂存源文件超出声明大小')
        const slice = buffer.subarray(0, read)
        hash.update(slice)
        let written = 0
        while (written < read) {
          const n = fs.writeSync(dstFd, slice, written, read - written)
          if (n <= 0) throw new Error('槽位文件写入失败')
          written += n
        }
      }
      if (total !== expected.bytes || hash.digest('hex') !== expected.sha256) {
        throw new Error('槽位文件拷贝哈希与签名不符')
      }
      fs.fsyncSync(dstFd)
      fs.closeSync(dstFd)
      dstFd = null
      fs.closeSync(srcFd)
      srcFd = null
      fs.renameSync(tmp, destPath)
    } finally {
      if (srcFd !== null) try { fs.closeSync(srcFd) } catch { /* Ignore. */ }
      if (dstFd !== null) try { fs.closeSync(dstFd) } catch { /* Ignore. */ }
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp) } catch { /* Ignore. */ }
    }
  })
}

function isSlotId(value: unknown): value is CoreSlotId {
  return value === 'a' || value === 'b'
}

function isFileHashes(raw: unknown): raw is CoreSlotFileHashes {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const obj = raw as Record<string, unknown>
  return typeof obj.asarSha256 === 'string' && HASH64_RE.test(obj.asarSha256)
    && typeof obj.asarBytes === 'number' && Number.isSafeInteger(obj.asarBytes) && obj.asarBytes > 0 && obj.asarBytes <= UPDATE_LIMITS.coreAsarBytes
    && typeof obj.networkRuntimeSha256 === 'string' && HASH64_RE.test(obj.networkRuntimeSha256)
    && typeof obj.networkRuntimeBytes === 'number' && Number.isSafeInteger(obj.networkRuntimeBytes) && obj.networkRuntimeBytes > 0 && obj.networkRuntimeBytes <= UPDATE_LIMITS.coreNetworkRuntimeBytes
}

export function parseCoreSlotState(raw: unknown): CoreSlotState | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  if (obj.schemaVersion !== 1 || !isSlotId(obj.activeSlot)) return null
  if (obj.phase === 'committed') {
    if (!isUpdateVersion(obj.version)
      || typeof obj.asarSha256 !== 'string' || !HASH64_RE.test(obj.asarSha256)
      || typeof obj.asarBytes !== 'number' || !Number.isSafeInteger(obj.asarBytes) || obj.asarBytes <= 0
      || typeof obj.networkRuntimeSha256 !== 'string' || !HASH64_RE.test(obj.networkRuntimeSha256)
      || typeof obj.networkRuntimeBytes !== 'number' || !Number.isSafeInteger(obj.networkRuntimeBytes) || obj.networkRuntimeBytes <= 0) {
      return null
    }
    if (obj.lastCommittedTxId !== undefined && (typeof obj.lastCommittedTxId !== 'string' || !UUID_RE.test(obj.lastCommittedTxId))) {
      return null
    }
    return {
      schemaVersion: 1,
      phase: 'committed',
      activeSlot: obj.activeSlot,
      version: obj.version,
      asarSha256: obj.asarSha256,
      asarBytes: obj.asarBytes,
      networkRuntimeSha256: obj.networkRuntimeSha256,
      networkRuntimeBytes: obj.networkRuntimeBytes,
      ...(obj.lastCommittedTxId ? { lastCommittedTxId: obj.lastCommittedTxId } : {}),
    }
  }
  if (obj.phase === 'verifying') {
    if (typeof obj.txId !== 'string' || !UUID_RE.test(obj.txId)
      || !isSlotId(obj.previousSlot) || obj.previousSlot === obj.activeSlot
      || !isUpdateVersion(obj.targetVersion) || !isUpdateVersion(obj.previousVersion)
      || typeof obj.coreSha256 !== 'string' || !HASH64_RE.test(obj.coreSha256)
      || !isFileHashes(obj.target) || !isFileHashes(obj.previous)
      || (obj.outcome !== null && obj.outcome !== 'clean-close' && obj.outcome !== 'handoff')
      || (obj.handoffUserDataHash !== null && (typeof obj.handoffUserDataHash !== 'string' || !/^[a-f0-9]{24}$/.test(obj.handoffUserDataHash)))
      || typeof obj.handoffCount !== 'number' || !Number.isSafeInteger(obj.handoffCount) || obj.handoffCount < 0
      || typeof obj.failedAttempts !== 'number' || !Number.isSafeInteger(obj.failedAttempts) || obj.failedAttempts < 0) {
      return null
    }
    let activeAttempt: { bootId: string; userDataHash: string } | null = null
    if (obj.activeAttempt !== null) {
      if (!obj.activeAttempt || typeof obj.activeAttempt !== 'object' || Array.isArray(obj.activeAttempt)) return null
      const att = obj.activeAttempt as Record<string, unknown>
      if (typeof att.bootId !== 'string' || !UUID_RE.test(att.bootId)
        || typeof att.userDataHash !== 'string' || !/^[a-f0-9]{24}$/.test(att.userDataHash)) return null
      activeAttempt = { bootId: att.bootId, userDataHash: att.userDataHash }
    }
    return {
      schemaVersion: 1,
      phase: 'verifying',
      txId: obj.txId,
      activeSlot: obj.activeSlot,
      previousSlot: obj.previousSlot,
      targetVersion: obj.targetVersion,
      previousVersion: obj.previousVersion,
      coreSha256: obj.coreSha256,
      target: obj.target,
      previous: obj.previous,
      activeAttempt,
      outcome: obj.outcome,
      handoffUserDataHash: obj.handoffUserDataHash,
      handoffCount: obj.handoffCount,
      failedAttempts: obj.failedAttempts,
    }
  }
  return null
}

export function readCoreSlotStateSync(installDir: string): CoreSlotState | null {
  try {
    return parseCoreSlotState(readJsonBoundedSync(coreStatePath(installDir), MAX_STATE_FILE_BYTES))
  } catch {
    return null
  }
}

export function parseCoreSlotReceipt(raw: unknown, expectedSlot?: CoreSlotId): CoreSlotReceipt | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  if (obj.schemaVersion !== 1 || !isSlotId(obj.slot)) return null
  if (expectedSlot && obj.slot !== expectedSlot) return null
  if (!isUpdateVersion(obj.version) || typeof obj.committed !== 'boolean') return null
  if (!isFileHashes(obj)) return null
  return {
    schemaVersion: 1,
    slot: obj.slot,
    version: obj.version,
    asarSha256: obj.asarSha256,
    asarBytes: obj.asarBytes,
    networkRuntimeSha256: obj.networkRuntimeSha256,
    networkRuntimeBytes: obj.networkRuntimeBytes,
    committed: obj.committed,
  }
}

export function readCoreSlotReceiptSync(installDir: string, slot: CoreSlotId): CoreSlotReceipt | null {
  try {
    return parseCoreSlotReceipt(readJsonBoundedSync(coreSlotReceiptPath(installDir, slot), MAX_STATE_FILE_BYTES), slot)
  } catch {
    return null
  }
}

export function writeCoreSlotReceiptSync(installDir: string, receipt: CoreSlotReceipt): void {
  writeJsonAtomicSync(coreSlotReceiptPath(installDir, receipt.slot), receipt)
}

export function readFailedCoreVersionsSync(installDir: string): FailedCoreVersionRecord[] {
  try {
    const raw = readJsonBoundedSync(coreFailedVersionsPath(installDir), MAX_STATE_FILE_BYTES)
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return []
    const obj = raw as Record<string, unknown>
    if (obj.schemaVersion !== 1 || !Array.isArray(obj.entries)) return []
    return obj.entries.filter((entry): entry is FailedCoreVersionRecord => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false
      const item = entry as Record<string, unknown>
      return isUpdateVersion(item.version)
        && typeof item.coreSha256 === 'string' && HASH64_RE.test(item.coreSha256)
        && typeof item.txId === 'string' && UUID_RE.test(item.txId)
        && (item.status === 'failed' || item.status === 'rolled-back')
        && typeof item.reason === 'string' && item.reason.length <= 512
        && typeof item.recordedAt === 'number' && Number.isSafeInteger(item.recordedAt) && item.recordedAt >= 0
    }).slice(-MAX_FAILED_CORE_ENTRIES)
  } catch {
    return []
  }
}

export function recordFailedCoreVersionSync(installDir: string, record: FailedCoreVersionRecord): boolean {
  try {
    const existing = readFailedCoreVersionsSync(installDir).filter(
      item => !(item.version === record.version && item.coreSha256 === record.coreSha256),
    )
    existing.push(record)
    const next: FailedCoreVersionsFile = { schemaVersion: 1, entries: existing.slice(-MAX_FAILED_CORE_ENTRIES) }
    writeJsonAtomicSync(coreFailedVersionsPath(installDir), next)
    return true
  } catch {
    // Best-effort under ENOSPC/permission errors; caller still proceeds with safe rollback.
    return false
  }
}

export function pruneObsoleteFailedCoreVersionsSync(installDir: string, currentInstalledVersion: string): void {
  try {
    const existing = readFailedCoreVersionsSync(installDir)
    if (existing.length === 0) return
    const kept = existing.filter(item => {
      try { return compareAppVersions(item.version, currentInstalledVersion) > 0 } catch { return false }
    })
    if (kept.length === existing.length) return
    writeJsonAtomicSync(coreFailedVersionsPath(installDir), { schemaVersion: 1, entries: kept })
  } catch { /* Best-effort housekeeping. */ }
}

export function isCoreVersionLockedFailed(
  records: readonly FailedCoreVersionRecord[],
  version: string,
  coreSha256?: string,
): FailedCoreVersionRecord | null {
  for (let index = records.length - 1; index >= 0; index--) {
    const item = records[index]!
    if (item.version === version && (!coreSha256 || item.coreSha256 === coreSha256)) {
      return item
    }
  }
  return null
}

/** Verifies both physical files inside a core slot and returns their measured hashes & package version. */
export function verifySlotFilesSync(
  installDir: string,
  slot: CoreSlotId,
  expected?: { version?: string; hashes?: CoreSlotFileHashes },
): { version: string; hashes: CoreSlotFileHashes } {
  const dir = coreSlotDir(installDir, slot)
  assertRegularPhysicalPath(dir, true)
  const asarPath = path.join(dir, 'app.asar')
  const runtimePath = path.join(dir, 'network-runtime.cjs')
  const asar = hashPhysicalFileSync(asarPath, UPDATE_LIMITS.coreAsarBytes)
  const runtime = hashPhysicalFileSync(runtimePath, UPDATE_LIMITS.coreNetworkRuntimeBytes)
  if (expected?.hashes) {
    if (asar.sha256 !== expected.hashes.asarSha256 || asar.bytes !== expected.hashes.asarBytes
      || runtime.sha256 !== expected.hashes.networkRuntimeSha256 || runtime.bytes !== expected.hashes.networkRuntimeBytes) {
      throw new Error(`槽位 ${slot} 核心文件哈希与预期不符`)
    }
  }
  const rawPkg = withNoAsar(() => readPhysicalAsarEmbeddedFile(asarPath, 'package.json'))
  const pkg = JSON.parse(rawPkg.toString('utf8')) as { name?: unknown; version?: unknown; main?: unknown }
  if (pkg.name !== 'fy1sync' || !isUpdateVersion(pkg.version) || pkg.main !== 'electron/main.cjs') {
    throw new Error(`槽位 ${slot} 内应用元数据无效`)
  }
  if (expected?.version && pkg.version !== expected.version) {
    throw new Error(`槽位 ${slot} 版本与预期不符`)
  }
  return {
    version: pkg.version,
    hashes: {
      asarSha256: asar.sha256,
      asarBytes: asar.bytes,
      networkRuntimeSha256: runtime.sha256,
      networkRuntimeBytes: runtime.bytes,
    },
  }
}

/**
 * Computes the live `runtimeFingerprint` directly from physical files inside an installed Windows directory.
 * Returns `null` if any required external resource is missing or tampered.
 */
export function readInstalledRuntimeFingerprintSync(
  installDir: string,
  electronVersion: string,
): string | null {
  try {
    return withNoAsar(() => {
      const normalized = normalizeInstallDir(installDir)
      const resourcesDir = path.join(normalized, 'resources')
      const outerAsar = path.join(resourcesDir, 'app.asar')
      assertRegularPhysicalPath(outerAsar, false)
      const bootstrapCode = readPhysicalAsarEmbeddedFile(outerAsar, 'bootstrap.cjs', 512 * 1024)
      const bootstrapCodeSha256 = createHash('sha256').update(bootstrapCode).digest('hex')

      const nativeExe = path.join(resourcesDir, 'native', 'browser-credentials.exe')
      const nativeManifestPath = path.join(resourcesDir, 'native', 'browser-credentials.json')
      const nativeDigest = hashPhysicalFileSync(nativeExe, 32 * 1024 * 1024)
      const nativeManifest = readJsonBoundedSync(nativeManifestPath, 64 * 1024) as { protocolVersion?: unknown; sha256?: unknown } | undefined
      if (!nativeManifest || typeof nativeManifest.protocolVersion !== 'number' || nativeManifest.sha256 !== nativeDigest.sha256) {
        return null
      }

      const toolsInventoryPath = path.join(resourcesDir, 'tools', 'inventory.json')
      const toolsInventoryDigest = hashPhysicalFileSync(toolsInventoryPath, 8 * 1024 * 1024)

      return computeRuntimeFingerprint({
        bootstrapCodeSha256,
        electronVersion,
        browserCredentialsSha256: nativeDigest.sha256,
        browserCredentialsProtocolVersion: nativeManifest.protocolVersion,
        toolsInventorySha256: toolsInventoryDigest.sha256,
      })
    })
  } catch {
    return null
  }
}

function windowsRegExePath(): string {
  const systemRoot = process.env.SystemRoot
  const root = systemRoot && /^[a-z]:[\\/]/i.test(systemRoot) ? systemRoot : 'C:\\Windows'
  return path.join(root, 'System32', 'reg.exe')
}

function queryRegStringSync(regKey: string, valueName: string, exec: typeof execFileSync = execFileSync): string | null {
  if (process.platform !== 'win32') return null
  try {
    const stdout = exec(windowsRegExePath(), ['query', regKey, '/v', valueName], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5_000,
    })
    const regex = new RegExp(`^\\s*${valueName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+REG_(?:EXPAND_)?SZ\\s+(.*)$`, 'im')
    const match = regex.exec(stdout)
    return match ? match[1]!.trim() : null
  } catch {
    return null
  }
}

/**
 * Cross-checks that the deterministic HKCU NSIS install & uninstall registry keys both point to `installDir`.
 */
export function verifyNsisInstallRegistrySync(
  installDir: string,
  exec: typeof execFileSync = execFileSync,
): boolean {
  if (process.platform !== 'win32') return false
  const installLocation = queryRegStringSync(FY1SYNC_NSIS_INSTALL_REG_KEY, 'InstallLocation', exec)
  const uninstallString = queryRegStringSync(FY1SYNC_NSIS_UNINSTALL_REG_KEY, 'UninstallString', exec)
  if (!installLocation || !uninstallString) return false
  const installId = canonicalDirectoryIdentity(installDir)
  if (canonicalDirectoryIdentity(installLocation) !== installId) return false
  const trimmed = uninstallString.trim()
  const quotedMatch = /^"([^"]+)"(?:\s|$)/.exec(trimmed)
  const uninstallerExe = quotedMatch ? quotedMatch[1]! : trimmed
  if (path.basename(uninstallerExe).toLowerCase() !== 'uninstall fy1sync.exe') return false
  return canonicalDirectoryIdentity(path.dirname(uninstallerExe)) === installId
}

/**
 * Updates HKCU Uninstall `DisplayVersion` and `DisplayName` AFTER a verified incremental update commits.
 * Never throws; returns `{ ok, error? }` so failures can be logged without disrupting the running app.
 */
export function syncNsisUninstallRegistrySync(
  installDir: string,
  version: string,
  exec: typeof execFileSync = execFileSync,
): { ok: boolean; error?: string } {
  if (process.platform !== 'win32') return { ok: false, error: 'non-windows' }
  if (!isUpdateVersion(version)) return { ok: false, error: 'invalid-version' }
  if (!verifyNsisInstallRegistrySync(installDir, exec)) {
    return { ok: false, error: 'registry-install-mismatch' }
  }
  const regExe = windowsRegExePath()
  try {
    exec(regExe, ['add', FY1SYNC_NSIS_UNINSTALL_REG_KEY, '/v', 'DisplayVersion', '/t', 'REG_SZ', '/d', version, '/f'], {
      windowsHide: true,
      stdio: 'ignore',
      timeout: 5_000,
    })
    exec(regExe, ['add', FY1SYNC_NSIS_UNINSTALL_REG_KEY, '/v', 'DisplayName', '/t', 'REG_SZ', '/d', `Fy1Sync ${version}`, '/f'], {
      windowsHide: true,
      stdio: 'ignore',
      timeout: 5_000,
    })
    return { ok: true }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * Lazily reconciles HKCU Uninstall `DisplayVersion` on subsequent committed boots if a prior sync failed
 * or the app exited right after committing a verified core slot. Reads the live committed version under
 * the install mutex so a delayed older process never downgrades registry metadata written by a newer slot.
 */
export function reconcileNsisUninstallRegistrySync(
  installDir: string,
  fallbackVersion?: string,
  exec: typeof execFileSync = execFileSync,
  provider: CoreLockProvider = defaultLockProvider,
): { synced: boolean; skipped?: boolean; version?: string; error?: string } {
  if (process.platform !== 'win32') {
    return { synced: false, skipped: true }
  }
  try {
    return withInstallMutex(installDir, () => {
      const liveState = readCoreSlotStateSync(installDir)
      if (liveState?.phase === 'verifying') {
        return { synced: false, skipped: true }
      }
      const version = liveState?.phase === 'committed' ? liveState.version : fallbackVersion
      if (!version || !isUpdateVersion(version)) {
        return { synced: false, skipped: true }
      }
      if (!verifyNsisInstallRegistrySync(installDir, exec)) {
        return { synced: false, skipped: true }
      }
      const currentDisplayVersion = queryRegStringSync(FY1SYNC_NSIS_UNINSTALL_REG_KEY, 'DisplayVersion', exec)
      if (currentDisplayVersion === version) {
        return { synced: false, skipped: true, version }
      }
      const result = syncNsisUninstallRegistrySync(installDir, version, exec)
      return { synced: result.ok, version, ...(result.error ? { error: result.error } : {}) }
    }, provider)
  } catch (error) {
    return { synced: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/** Pre-flight eligibility check for incremental core slot updates on the current Windows NSIS install. */
export function canPerformCoreSlotUpdateSync(
  installDir: string,
  options: { requireNsisRegistry?: boolean; exec?: typeof execFileSync } = {},
): boolean {
  try {
    const normalized = normalizeInstallDir(installDir)
    assertRegularPhysicalPath(normalized, true)
    assertRegularPhysicalPath(path.join(normalized, 'Fy1Sync.exe'), false)
    assertRegularPhysicalPath(path.join(normalized, 'Uninstall Fy1Sync.exe'), false)
    assertRegularPhysicalPath(coreRootDir(normalized), true)
    if (options.requireNsisRegistry !== false && process.platform === 'win32') {
      if (!verifyNsisInstallRegistrySync(normalized, options.exec)) return false
    }
    // Verify write permission in `resources/core` before exiting or staging.
    const probePath = path.join(coreRootDir(normalized), `.write-probe-${randomUUID()}.tmp`)
    withNoAsar(() => {
      const fd = fs.openSync(probePath, 'wx', 0o600)
      fs.closeSync(fd)
      fs.unlinkSync(probePath)
    })
    return true
  } catch {
    return false
  }
}

export interface CoreBootResolution {
  installDir: string
  activeSlot: CoreSlotId
  slotDir: string
  asarPath: string
  mainEntryPath: string
  networkRuntimePath: string
  version: string
  phase: 'committed' | 'verifying'
  txId: string | null
  bootId: string
  isVerificationOwner: boolean
  targetVersion: string | null
  previousVersion: string | null
  coreSha256: string | null
  rolledBackOnBoot: boolean
  releaseSlotLease(): void
  releaseAttemptLease(): void
}

function recoverCorruptStateSync(
  installDir: string,
  failedRecords: readonly FailedCoreVersionRecord[],
  options: { excludeSlot?: CoreSlotId; requireStateWrite?: boolean } = {},
): CommittedCoreSlotState {
  const candidates: Array<{ slot: CoreSlotId; version: string; hashes: CoreSlotFileHashes }> = []
  for (const slot of ['a', 'b'] as const) {
    if (options.excludeSlot && slot === options.excludeSlot) continue
    try {
      const receipt = readCoreSlotReceiptSync(installDir, slot)
      if (!receipt || !receipt.committed) continue
      if (isCoreVersionLockedFailed(failedRecords, receipt.version)) continue
      const verified = verifySlotFilesSync(installDir, slot, {
        version: receipt.version,
        hashes: {
          asarSha256: receipt.asarSha256,
          asarBytes: receipt.asarBytes,
          networkRuntimeSha256: receipt.networkRuntimeSha256,
          networkRuntimeBytes: receipt.networkRuntimeBytes,
        },
      })
      candidates.push({ slot, ...verified })
    } catch { /* Slot empty, uncommitted, or invalid. */ }
  }
  if (candidates.length === 0) throw new Error('所有核心槽位均缺失或已损坏，请使用完整安装包修复')
  candidates.sort((left, right) => compareAppVersions(right.version, left.version))
  const chosen = candidates[0]!
  const recovered: CommittedCoreSlotState = {
    schemaVersion: 1,
    phase: 'committed',
    activeSlot: chosen.slot,
    version: chosen.version,
    asarSha256: chosen.hashes.asarSha256,
    asarBytes: chosen.hashes.asarBytes,
    networkRuntimeSha256: chosen.hashes.networkRuntimeSha256,
    networkRuntimeBytes: chosen.hashes.networkRuntimeBytes,
  }
  if (options.requireStateWrite) {
    writeJsonAtomicSync(coreStatePath(installDir), recovered)
  } else {
    try { writeJsonAtomicSync(coreStatePath(installDir), recovered) } catch { /* Still boot chosen slot under ENOSPC. */ }
  }
  return recovered
}

/**
 * Deterministic bootstrapper state machine executed synchronously inside immutable `resources/app.asar/bootstrap.cjs`
 * BEFORE any candidate `main.cjs` is required.
 */
export function prepareCoreBootSync(options: {
  installDir: string
  userDataDir: string
  provider?: CoreLockProvider
  now?: () => number
}): CoreBootResolution {
  const installDir = normalizeInstallDir(options.installDir)
  const provider = options.provider ?? defaultLockProvider
  const now = options.now ?? Date.now
  const currentUserDataHash = userDataKeyHash(options.userDataDir)
  const bootId = randomUUID()

  return withInstallMutex(installDir, () => {
    assertRegularPhysicalPath(coreRootDir(installDir), true)
    const failedRecords = readFailedCoreVersionsSync(installDir)
    let state = readCoreSlotStateSync(installDir)
    if (!state) {
      state = recoverCorruptStateSync(installDir, failedRecords)
    }

    const buildResolution = (
      slot: CoreSlotId,
      version: string,
      phase: 'committed' | 'verifying',
      extra: {
        txId: string | null
        isVerificationOwner: boolean
        targetVersion: string | null
        previousVersion: string | null
        coreSha256: string | null
        rolledBackOnBoot: boolean
        attemptLease: CoreLeaseHandle | null
      },
    ): CoreBootResolution => {
      const slotDir = coreSlotDir(installDir, slot)
      const slotLease = acquireSlotLease(installDir, slot, bootId, provider)
      return {
        installDir,
        activeSlot: slot,
        slotDir,
        asarPath: path.join(slotDir, 'app.asar'),
        mainEntryPath: path.join(slotDir, 'app.asar', 'electron', 'main.cjs'),
        networkRuntimePath: path.join(slotDir, 'network-runtime.cjs'),
        version,
        phase,
        txId: extra.txId,
        bootId,
        isVerificationOwner: extra.isVerificationOwner,
        targetVersion: extra.targetVersion,
        previousVersion: extra.previousVersion,
        coreSha256: extra.coreSha256,
        rolledBackOnBoot: extra.rolledBackOnBoot,
        releaseSlotLease: () => slotLease.release(),
        releaseAttemptLease: () => extra.attemptLease?.release(),
      }
    }

    const rollbackToPrevious = (verifying: VerifyingCoreSlotState, reason: string, alreadyRecorded: boolean): CoreBootResolution => {
      // Always verify previous slot before switching back.
      const prevVerified = verifySlotFilesSync(installDir, verifying.previousSlot, {
        version: verifying.previousVersion,
        hashes: verifying.previous,
      })
      if (!alreadyRecorded) {
        recordFailedCoreVersionSync(installDir, {
          version: verifying.targetVersion,
          coreSha256: verifying.coreSha256,
          txId: verifying.txId,
          status: 'rolled-back',
          reason,
          recordedAt: now(),
        })
      }
      const committedPrevious: CommittedCoreSlotState = {
        schemaVersion: 1,
        phase: 'committed',
        activeSlot: verifying.previousSlot,
        version: prevVerified.version,
        asarSha256: prevVerified.hashes.asarSha256,
        asarBytes: prevVerified.hashes.asarBytes,
        networkRuntimeSha256: prevVerified.hashes.networkRuntimeSha256,
        networkRuntimeBytes: prevVerified.hashes.networkRuntimeBytes,
      }
      try {
        writeJsonAtomicSync(coreStatePath(installDir), committedPrevious)
      } catch {
        // Under ENOSPC, still boot verified previous slot cleanly.
      }
      return buildResolution(verifying.previousSlot, prevVerified.version, 'committed', {
        txId: null,
        isVerificationOwner: false,
        targetVersion: null,
        previousVersion: null,
        coreSha256: null,
        rolledBackOnBoot: true,
        attemptLease: null,
      })
    }

    if (state.phase === 'committed') {
      try {
        const slotDir = coreSlotDir(installDir, state.activeSlot)
        const asarPath = path.join(slotDir, 'app.asar')
        const runtimePath = path.join(slotDir, 'network-runtime.cjs')
        assertRegularPhysicalPath(asarPath, false)
        assertRegularPhysicalPath(runtimePath, false)
        withNoAsar(() => {
          const asarStat = fs.statSync(asarPath)
          const runtimeStat = fs.statSync(runtimePath)
          if (asarStat.size !== state.asarBytes || runtimeStat.size !== state.networkRuntimeBytes) {
            throw new Error('已提交核心槽位文件大小与状态记录不符')
          }
        })
        return buildResolution(state.activeSlot, state.version, 'committed', {
          txId: null,
          isVerificationOwner: false,
          targetVersion: null,
          previousVersion: null,
          coreSha256: null,
          rolledBackOnBoot: false,
          attemptLease: null,
        })
      } catch {
        // Re-verify ALL slots against their committed per-slot receipts (do not blindly exclude activeSlot,
        // so a single-slot install with only a corrupt state.json size field can still self-heal cleanly).
        const recovered = recoverCorruptStateSync(installDir, failedRecords)
        return buildResolution(recovered.activeSlot, recovered.version, 'committed', {
          txId: null,
          isVerificationOwner: false,
          targetVersion: null,
          previousVersion: null,
          coreSha256: null,
          rolledBackOnBoot: recovered.activeSlot !== state.activeSlot,
          attemptLease: null,
        })
      }
    }

    // Power-loss replay rule: if failed-versions.json already recorded this target, complete rollback immediately.
    const recordedFailure = isCoreVersionLockedFailed(failedRecords, state.targetVersion, state.coreSha256)
    if (recordedFailure) {
      return rollbackToPrevious(state, recordedFailure.reason, true)
    }

    // If another verifying owner is currently alive, join as read-only observer without mutating state.
    if (state.activeAttempt && isAttemptAlive(installDir, state.activeAttempt.bootId, provider)) {
      return buildResolution(state.activeSlot, state.targetVersion, 'verifying', {
        txId: state.txId,
        isVerificationOwner: false,
        targetVersion: state.targetVersion,
        previousVersion: state.previousVersion,
        coreSha256: state.coreSha256,
        rolledBackOnBoot: false,
        attemptLease: null,
      })
    }

    // Previous attempt is no longer alive: evaluate its recorded outcome before deciding next step.
    let failedAttempts = state.failedAttempts
    let handoffCount = state.handoffCount
    let outcome = state.outcome
    let handoffUserDataHash = state.handoffUserDataHash
    let rollbackReason = 'new-core-boot-failed'

    if (state.activeAttempt) {
      if (outcome === 'clean-close') {
        outcome = null
        handoffUserDataHash = null
      } else if (outcome === 'handoff') {
        if (handoffUserDataHash && handoffUserDataHash !== currentUserDataHash) {
          // A different profile launched while expecting the original profile's safe-restart successor:
          // do NOT consume the single handoff exemption; boot read-only observer on the active slot.
          return buildResolution(state.activeSlot, state.targetVersion, 'verifying', {
            txId: state.txId,
            isVerificationOwner: false,
            targetVersion: state.targetVersion,
            previousVersion: state.previousVersion,
            coreSha256: state.coreSha256,
            rolledBackOnBoot: false,
            attemptLease: null,
          })
        }
        outcome = null
        handoffUserDataHash = null
        if (handoffCount < 1) {
          handoffCount += 1
        } else {
          failedAttempts += 1
          rollbackReason = 'safe-restart-handoff-exhausted'
        }
      } else {
        failedAttempts += 1
        rollbackReason = 'previous-attempt-crashed'
      }
    }

    if (failedAttempts >= 1) {
      return rollbackToPrevious(state, rollbackReason, false)
    }

    // Verify full integrity of the candidate slot BEFORE executing a single line of candidate code.
    try {
      verifySlotFilesSync(installDir, state.activeSlot, {
        version: state.targetVersion,
        hashes: state.target,
      })
    } catch {
      return rollbackToPrevious(state, 'candidate-slot-corrupt', false)
    }

    // Claim verification ownership with a kernel-owned attempt lease.
    const attemptLease = acquireAttemptLease(installDir, bootId, provider)
    const nextState: VerifyingCoreSlotState = {
      ...state,
      activeAttempt: { bootId, userDataHash: currentUserDataHash },
      outcome: null,
      handoffUserDataHash: null,
      handoffCount,
      failedAttempts,
    }
    try {
      writeJsonAtomicSync(coreStatePath(installDir), nextState)
    } catch (error) {
      attemptLease.release()
      throw error
    }

    return buildResolution(state.activeSlot, state.targetVersion, 'verifying', {
      txId: state.txId,
      isVerificationOwner: true,
      targetVersion: state.targetVersion,
      previousVersion: state.previousVersion,
      coreSha256: state.coreSha256,
      rolledBackOnBoot: false,
      attemptLease,
    })
  }, provider)
}

export interface StageAndSwitchCoreOptions {
  installDir: string
  currentActiveSlot: CoreSlotId
  stagedAsarPath: string
  stagedNetworkRuntimePath: string
  targetVersion: string
  coreSha256: string
  expectedAsar: CoreUpdateFileDigest
  expectedNetworkRuntime: CoreUpdateFileDigest
  /** Optional authorization guard re-executed inside the install mutex right before switching state.json. */
  verifyAuthorizedInsideLock?: () => void
  provider?: CoreLockProvider
  now?: () => number
}

/**
 * Stages verified core files into the inactive A/B slot (with strict slot occupancy check) and
 * atomically switches `resources/core/state.json` to `phase: 'verifying'`.
 */
export function stageAndSwitchCoreSlotSync(options: StageAndSwitchCoreOptions): { txId: string; targetSlot: CoreSlotId } {
  const installDir = normalizeInstallDir(options.installDir)
  const provider = options.provider ?? defaultLockProvider

  return withInstallMutex(installDir, () => {
    assertRegularPhysicalPath(coreRootDir(installDir), true)
    options.verifyAuthorizedInsideLock?.()
    const state = readCoreSlotStateSync(installDir)
    if (!state || state.phase !== 'committed') {
      throw new Error('当前安装目录已有未完成的增量更新验证，请先重启完成当前验证')
    }
    if (state.activeSlot !== options.currentActiveSlot) {
      throw new Error('安装目录已由其他实例切换到新槽位，请重启应用')
    }
    if (compareAppVersions(options.targetVersion, state.version) <= 0) {
      throw new Error('目标版本不高于当前已提交版本，拒绝降级切换')
    }

    const targetSlot = otherSlot(state.activeSlot)
    if (isSlotOccupied(installDir, targetSlot, provider)) {
      throw new CoreSlotBusyError(targetSlot)
    }

    // Re-verify the currently active slot's physical files against committed hashes in state.json
    // so corrupt active files can never be re-certified into a `committed: true` rollback receipt.
    const previousVerified = verifySlotFilesSync(installDir, state.activeSlot, {
      version: state.version,
      hashes: {
        asarSha256: state.asarSha256,
        asarBytes: state.asarBytes,
        networkRuntimeSha256: state.networkRuntimeSha256,
        networkRuntimeBytes: state.networkRuntimeBytes,
      },
    })
    writeCoreSlotReceiptSync(installDir, {
      schemaVersion: 1,
      slot: state.activeSlot,
      version: previousVerified.version,
      ...previousVerified.hashes,
      committed: true,
    })

    // Invalidate any stale receipt in the inactive target slot BEFORE overwriting its files,
    // so an interrupted mid-copy power loss can never recover a mixed-version slot.
    const targetReceiptPath = coreSlotReceiptPath(installDir, targetSlot)
    withNoAsar(() => {
      if (fs.existsSync(targetReceiptPath)) {
        assertRegularPhysicalPath(targetReceiptPath, false)
        fs.unlinkSync(targetReceiptPath)
      }
    })

    // Write BOTH candidate files into the inactive slot durably before touching state.json.
    const destDir = coreSlotDir(installDir, targetSlot)
    const destAsar = path.join(destDir, 'app.asar')
    const destRuntime = path.join(destDir, 'network-runtime.cjs')
    copyPhysicalFileAtomicSync(options.stagedAsarPath, destAsar, options.expectedAsar)
    copyPhysicalFileAtomicSync(options.stagedNetworkRuntimePath, destRuntime, options.expectedNetworkRuntime)

    // Re-verify final files on disk in the inactive slot and embedded package.json metadata.
    const targetVerified = verifySlotFilesSync(installDir, targetSlot, {
      version: options.targetVersion,
      hashes: {
        asarSha256: options.expectedAsar.sha256,
        asarBytes: options.expectedAsar.bytes,
        networkRuntimeSha256: options.expectedNetworkRuntime.sha256,
        networkRuntimeBytes: options.expectedNetworkRuntime.bytes,
      },
    })
    verifyPhysicalAsarMetadata(destAsar, options.targetVersion)

    // Write uncommitted slot receipt; only `commitVerifiedCoreSlotSync` flips `committed` to `true`.
    writeCoreSlotReceiptSync(installDir, {
      schemaVersion: 1,
      slot: targetSlot,
      version: targetVerified.version,
      ...targetVerified.hashes,
      committed: false,
    })

    // Final authorization check inside the install mutex right before committing the pointer switch.
    options.verifyAuthorizedInsideLock?.()

    // Final atomic pointer switch ONLY after both target files are durable and verified on disk.
    const txId = randomUUID()
    const verifyingState: VerifyingCoreSlotState = {
      schemaVersion: 1,
      phase: 'verifying',
      txId,
      activeSlot: targetSlot,
      previousSlot: state.activeSlot,
      targetVersion: targetVerified.version,
      previousVersion: previousVerified.version,
      coreSha256: options.coreSha256,
      target: targetVerified.hashes,
      previous: previousVerified.hashes,
      activeAttempt: null,
      outcome: null,
      handoffUserDataHash: null,
      handoffCount: 0,
      failedAttempts: 0,
    }
    writeJsonAtomicSync(coreStatePath(installDir), verifyingState)
    return { txId, targetSlot }
  }, provider)
}

/** Single atomic commit point executed by the verifying owner when healthy boot succeeds. */
export function commitVerifiedCoreSlotSync(options: {
  installDir: string
  txId: string
  bootId: string
  provider?: CoreLockProvider
}): { committed: boolean; version?: string } {
  const installDir = normalizeInstallDir(options.installDir)
  const provider = options.provider ?? defaultLockProvider

  return withInstallMutex(installDir, () => {
    const state = readCoreSlotStateSync(installDir)
    if (!state || state.phase !== 'verifying' || state.txId !== options.txId || state.activeAttempt?.bootId !== options.bootId) {
      return { committed: false }
    }
    writeCoreSlotReceiptSync(installDir, {
      schemaVersion: 1,
      slot: state.activeSlot,
      version: state.targetVersion,
      asarSha256: state.target.asarSha256,
      asarBytes: state.target.asarBytes,
      networkRuntimeSha256: state.target.networkRuntimeSha256,
      networkRuntimeBytes: state.target.networkRuntimeBytes,
      committed: true,
    })
    const committed: CommittedCoreSlotState = {
      schemaVersion: 1,
      phase: 'committed',
      activeSlot: state.activeSlot,
      version: state.targetVersion,
      asarSha256: state.target.asarSha256,
      asarBytes: state.target.asarBytes,
      networkRuntimeSha256: state.target.networkRuntimeSha256,
      networkRuntimeBytes: state.target.networkRuntimeBytes,
      lastCommittedTxId: state.txId,
    }
    writeJsonAtomicSync(coreStatePath(installDir), committed)
    pruneObsoleteFailedCoreVersionsSync(installDir, state.targetVersion)
    return { committed: true, version: state.targetVersion }
  }, provider)
}

/**
 * Fallback executed when a previously committed slot fails to load (`require()` throws due to on-disk corruption):
 * verifies whether the backup slot has a healthy `committed: true` receipt and full SHA-256 match, and switches to it.
 */
export function fallbackFromCorruptCommittedSlotSync(options: {
  installDir: string
  failedSlot: CoreSlotId
  provider?: CoreLockProvider
}): { recovered: boolean; fallbackSlot?: CoreSlotId; version?: string } {
  const installDir = normalizeInstallDir(options.installDir)
  const provider = options.provider ?? defaultLockProvider
  return withInstallMutex(installDir, () => {
    const state = readCoreSlotStateSync(installDir)
    if (!state || state.phase !== 'committed' || state.activeSlot !== options.failedSlot) {
      return { recovered: false }
    }
    const failedRecords = readFailedCoreVersionsSync(installDir)
    try {
      const recovered = recoverCorruptStateSync(installDir, failedRecords, {
        excludeSlot: options.failedSlot,
        requireStateWrite: true,
      })
      return { recovered: true, fallbackSlot: recovered.activeSlot, version: recovered.version }
    } catch {
      return { recovered: false }
    }
  }, provider)
}

/** Records a clean user close before 3s healthy boot so next launch retries verification without counting failure. */
export function markCoreCleanCloseSync(options: {
  installDir: string
  txId: string
  bootId: string
  provider?: CoreLockProvider
}): boolean {
  const installDir = normalizeInstallDir(options.installDir)
  const provider = options.provider ?? defaultLockProvider
  return withInstallMutex(installDir, () => {
    const state = readCoreSlotStateSync(installDir)
    if (!state || state.phase !== 'verifying' || state.txId !== options.txId || state.activeAttempt?.bootId !== options.bootId) {
      return false
    }
    if (state.outcome !== null) return false
    writeJsonAtomicSync(coreStatePath(installDir), { ...state, outcome: 'clean-close', handoffUserDataHash: null })
    return true
  }, provider)
}

/** Records a scoped StartupGuard safe-restart handoff so only the expected userData successor gets the exemption. */
export function markCoreSafeRestartHandoffSync(options: {
  installDir: string
  txId: string
  bootId: string
  userDataDir: string
  provider?: CoreLockProvider
}): boolean {
  const installDir = normalizeInstallDir(options.installDir)
  const provider = options.provider ?? defaultLockProvider
  return withInstallMutex(installDir, () => {
    const state = readCoreSlotStateSync(installDir)
    if (!state || state.phase !== 'verifying' || state.txId !== options.txId || state.activeAttempt?.bootId !== options.bootId) {
      return false
    }
    if (state.outcome !== null) return false
    writeJsonAtomicSync(coreStatePath(installDir), {
      ...state,
      outcome: 'handoff',
      handoffUserDataHash: userDataKeyHash(options.userDataDir),
    })
    return true
  }, provider)
}

/**
 * Rolls back an active verifying transaction to `previousSlot` (`committed`) and records the failure lock.
 * Caller must launch a fresh process (never require `previousSlot` into a polluted Electron process).
 */
export function rollbackVerifiedCoreSlotSync(options: {
  installDir: string
  txId: string
  bootId: string
  reason: string
  provider?: CoreLockProvider
  now?: () => number
}): boolean {
  const installDir = normalizeInstallDir(options.installDir)
  const provider = options.provider ?? defaultLockProvider
  const now = options.now ?? Date.now
  return withInstallMutex(installDir, () => {
    const state = readCoreSlotStateSync(installDir)
    if (!state || state.phase !== 'verifying' || state.txId !== options.txId || state.activeAttempt?.bootId !== options.bootId) {
      return false
    }
    recordFailedCoreVersionSync(installDir, {
      version: state.targetVersion,
      coreSha256: state.coreSha256,
      txId: state.txId,
      status: 'rolled-back',
      reason: options.reason,
      recordedAt: now(),
    })
    const committedPrevious: CommittedCoreSlotState = {
      schemaVersion: 1,
      phase: 'committed',
      activeSlot: state.previousSlot,
      version: state.previousVersion,
      asarSha256: state.previous.asarSha256,
      asarBytes: state.previous.asarBytes,
      networkRuntimeSha256: state.previous.networkRuntimeSha256,
      networkRuntimeBytes: state.previous.networkRuntimeBytes,
    }
    try {
      writeJsonAtomicSync(coreStatePath(installDir), committedPrevious)
    } catch {
      // Failed-versions record already guarantees replay rollback on next boot.
    }
    return true
  }, provider)
}
