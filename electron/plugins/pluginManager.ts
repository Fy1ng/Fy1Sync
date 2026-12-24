import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import type { UtilityProcess } from 'electron'
import { PrivateJsonStore } from '../privateJsonStore'
import {
  comparePluginSemver,
  mimeTypeForPluginAsset,
  parsePluginManifest,
  parsePluginSemver,
  PluginManifestError,
  resolveInsidePluginRoot,
} from './manifest'
import { extractPluginZipToDirectory, inspectPluginZipManifest, ZipExtractError } from './zipExtract'
import type { DouyuPluginBridge } from './douyuBridge'
import type { PluginAuthBridge } from './authBridge'
import type { PluginNetworkBridge } from './networkBridge'
import type { PluginSocketBridge } from './socketBridge'
import type { PluginToolsBridge } from './toolsBridge'
import {
  PlatformConflictError,
  PlatformHostRouter,
  type CatalogPreparedResult,
  type PlatformCallOperation,
  type PlatformOwnerChangeEvent,
  type PlatformReservationOptions,
  type PluginPlatformDescriptor,
} from './platformHost'
import type {
  BundledPluginSummary,
  DouyuGiftPriceItem,
  DouyuWriteLeaseContext,
  PluginCallResult,
  PluginEventPayload,
  PluginHostProcessState,
  PluginLogEntry,
  PluginLogLevel,
  PluginManifest,
  PluginNetRequest,
  PluginNetSocketAuthGuard,
  PluginNetSocketRequest,
  PluginNetStreamRequest,
  PluginOriginKind,
  PluginPackagePreview,
  PluginRestoreBundledFailure,
  PluginRestoreBundledResult,
  PluginRuntimeSnapshot,
  PluginRuntimeState,
  PluginSourceKind,
  PluginSummary,
  PluginYtDlpRunRequest,
} from '../../packages/plugin-sdk'

function isRegularFile(target: string): boolean {
  try {
    return fs.statSync(target).isFile()
  } catch {
    return false
  }
}

export interface PluginInstallTargetExpectation {
  readonly pluginId: string
  readonly existing: {
    readonly version: string
    readonly source: PluginSourceKind
    readonly updatedAt: number
    readonly enabled: boolean
  } | null
}

const MAX_PACKAGE_ARCHIVE_BYTES = 32 * 1024 * 1024
const BUNDLED_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/
const BUNDLED_PLUGIN_ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/
const BUNDLED_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.fy$/
const BUNDLED_SHA256_RE = /^[a-f0-9]{64}$/
const WINDOWS_RESERVED_BASENAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/
export const FORBIDDEN_BUNDLED_PLUGIN_IDS: ReadonlySet<string> = new Set(['fy1.douyu-ex-pilot'])

function normalizeRelPosix(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/\/+$/, '')
}

function normalizeComparableFsPath(absPath: string): string {
  const resolved = path.resolve(absPath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function isStrictSubPath(parentAbs: string, candidateAbs: string): boolean {
  const parentNorm = normalizeComparableFsPath(parentAbs)
  const candNorm = normalizeComparableFsPath(candidateAbs)
  if (parentNorm === candNorm) return false
  const prefix = parentNorm.endsWith(path.sep) ? parentNorm : `${parentNorm}${path.sep}`
  return candNorm.startsWith(prefix)
}

function makeVersionedInstallRelPath(pluginId: string, version: string, sha256: string): string {
  const safeVersion = version.replace(/[^0-9A-Za-z._-]/g, '_').replace(/[. ]+$/, '') || '0.0.0'
  const sha8 = sha256.slice(0, 8).toLowerCase()
  const nonce8 = randomUUID().replace(/-/g, '').slice(0, 8)
  return `${pluginId}/${safeVersion}-${sha8}-${nonce8}`
}

function derivePluginOrigin(record: Pick<InstalledPluginRecord, 'source' | 'origin'>): PluginOriginKind {
  if (record.origin === 'bundled' || record.origin === 'user' || record.origin === 'dev') {
    return record.origin
  }
  return record.source === 'dev' ? 'dev' : 'user'
}

/**
 * Platform plugins activate their backend workers lazily on first platform demand or RPC invoke
 * (`dormant -> activating -> ready`), even when they expose lightweight frontend UI slots
 * (such as `fy1.platform-douyu`'s Native Gift Provider). Non-platform plugins without declared
 * platforms (e.g. `douyu-ex-pilot` with background automations) stay eager.
 */
export function isLazyPlatformPlugin(manifest: PluginManifest | null | undefined): boolean {
  return Boolean(manifest?.backend && (manifest.platforms?.length ?? 0) > 0)
}

export function resolveBundledPluginsDir(options: {
  readonly env: NodeJS.ProcessEnv
  readonly isPackaged: boolean
  readonly mainDir: string
  readonly e2e?: boolean
  readonly offlineE2e?: boolean
}): string | undefined {
  if (options.env.STREAM_SYNC_DISABLE_BUNDLED_PLUGINS === '1') return undefined
  const explicit = options.env.STREAM_SYNC_BUNDLED_PLUGINS_DIR?.trim()
  if (explicit) return path.resolve(explicit)
  if (options.isPackaged) return path.join(options.mainDir, '..', 'plugins')
  return path.join(path.resolve(options.mainDir, '../..'), 'dist', 'plugins')
}

/**
 * Reads a plugin package file through a single opened file descriptor with strict upper-bound
 * chunk reads, eliminating the `statSync -> readFileSync` TOCTOU size/OOM race.
 */
function readBoundedPackageFile(filePath: string, maxBytes = MAX_PACKAGE_ARCHIVE_BYTES): { archive: Buffer; fileSize: number } {
  const resolved = path.resolve(filePath)
  let fd: number
  try {
    fd = fs.openSync(resolved, 'r')
  } catch {
    throw new PluginManagerError('invalid-archive', '未找到指定的插件包文件')
  }
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile()) {
      throw new PluginManagerError('invalid-archive', '目标不是有效的插件包文件')
    }
    if (stat.size < 22 || stat.size > maxBytes) {
      throw new PluginManagerError('invalid-archive', '插件包大小超出限制或格式无效')
    }
    const chunks: Buffer[] = []
    let total = 0
    const buf = Buffer.allocUnsafe(64 * 1024)
    for (;;) {
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, null)
      if (bytesRead <= 0) break
      total += bytesRead
      if (total > maxBytes) {
        throw new PluginManagerError('invalid-archive', '插件包大小超出限制或格式无效')
      }
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)))
    }
    if (total < 22) {
      throw new PluginManagerError('invalid-archive', '插件包大小超出限制或格式无效')
    }
    const archive = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total)
    return { archive, fileSize: total }
  } finally {
    try { fs.closeSync(fd) } catch { /* Best-effort close. */ }
  }
}

export interface InstalledPluginRecord {
  id: string
  source: PluginSourceKind
  /** Absolute directory for `dev`; relative to `<userData>/plugins/installed/` for `installed`. */
  path: string
  enabled: boolean
  installedAt: number
  updatedAt: number
  origin?: PluginOriginKind
  bundledVersion?: string
  packageSha256?: string
}

export interface DismissedBundledRecord {
  readonly dismissedAt: number
  readonly version: string
}

interface PendingVerifyingBundledEntry {
  readonly action: 'installed' | 'upgraded'
  readonly previousDiskRecord?: InstalledPluginRecord
  readonly stagedDir: string
  userToggledEnabled?: boolean
}

interface PendingBundledStagingFile {
  readonly version: 1
  readonly coreVersion: string
  readonly activeSlot: string
  readonly stagedDirs: readonly string[]
}

export interface CoreBootContext {
  readonly phase: 'committed' | 'verifying'
  readonly version: string
  readonly activeSlot: string
}

interface BundledManifestEntry {
  readonly slug: string
  readonly id: string
  readonly name: string
  readonly version: string
  readonly file: string
  readonly sha256: string
  readonly bytes: number
}

interface PluginRegistryFile {
  version: 1
  plugins: InstalledPluginRecord[]
  bundledInitialized?: boolean
  dismissedBundled?: Record<string, DismissedBundledRecord>
  bundledEnabledOverrides?: Record<string, boolean>
  registryRecovered?: boolean
}

interface ManagedPlugin {
  record: InstalledPluginRecord
  rootDir: string
  manifest: PluginManifest | null
  status: PluginRuntimeState
  generation: number
  hostState: PluginHostProcessState
  hostError?: string
  crashTimestamps: number[]
  restartTimer: ReturnType<typeof setTimeout> | null
  lastError?: string
}

interface PendingWorkerCall {
  resolve: (res: PluginCallResult<unknown>) => void
  timer: ReturnType<typeof setTimeout>
  cleanup?: () => void
}

interface PluginWorkerInstance {
  readonly pluginId: string
  readonly generation: number
  readonly ownerKey: string
  readonly child: PluginWorkerProcessLike
  readonly exitPromise: Promise<void>
  intentionalStop: boolean
  activationSettled: boolean
  activationFailed: boolean
  activationConflictError?: string
  exited: boolean
  readonly pendingCalls: Map<string, PendingWorkerCall>
  readonly pendingPlatformCalls: Map<string, PendingWorkerCall>
}

export interface PluginWorkerProcessLike {
  postMessage(message: unknown): void
  kill(): boolean
  on(event: 'message', listener: (message: unknown) => void): void
  on(event: 'exit', listener: (code: number) => void): void
  once(event: 'exit', listener: (code: number) => void): void
  readonly stderr?: NodeJS.ReadableStream | null
}

export interface PluginDiagnosticEvent {
  readonly kind: 'log' | 'rpc-error'
  readonly pluginId: string
  readonly level?: PluginLogLevel
  readonly method?: string
  readonly code?: string
  readonly message: string
}

export interface PluginManagerOptions {
  userDataDir: string
  workerEntryPath: string
  bundledPluginsDir?: string
  coreBootContext?: CoreBootContext
  safeMode?: boolean
  safeModeReason?: string
  /** Legacy transitional option retained as no-op after built-in platforms were retired. */
  builtinPlatformsEnabled?: boolean
  platformHost?: PlatformHostRouter
  douyuBridge?: DouyuPluginBridge
  networkBridge?: PluginNetworkBridge
  socketBridge?: PluginSocketBridge
  authBridge?: PluginAuthBridge
  toolsBridge?: PluginToolsBridge
  forkWorker?: (entryPath: string, pluginId?: string) => PluginWorkerProcessLike
  /** Optional directory rename hook for deterministic update-rollback testing. */
  renameDir?: (from: string, to: string) => void
  workerLoadTimeoutMs?: number
  danmakuOpenTimeoutMs?: number
  onStateChanged?: (snapshot: PluginRuntimeSnapshot) => void
  onPluginEvent?: (event: PluginEventPayload) => void
  onDiagnostic?: (event: PluginDiagnosticEvent) => void
  now?: () => number
}

const MAX_LOGS_PER_PLUGIN = 200
const MAX_CRASHES_IN_WINDOW = 3
const CRASH_WINDOW_MS = 60_000
const WORKER_READY_TIMEOUT_MS = 10_000
const WORKER_STOP_TIMEOUT_MS = 3_000
const WORKER_INVOKE_TIMEOUT_MS = 60_000

export class PluginManagerError extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
    this.name = 'PluginManagerError'
  }
}

export class PluginManager {
  readonly platformHost: PlatformHostRouter
  private readonly registryStore: PrivateJsonStore<PluginRegistryFile>
  private readonly pendingStagingStore: PrivateJsonStore<PendingBundledStagingFile>
  private readonly pendingStagingFilePath: string
  private readonly pluginsRoot: string
  private readonly installedRoot: string
  private readonly stagingRoot: string
  private readonly dataRoot: string
  private readonly plugins = new Map<string, ManagedPlugin>()
  private readonly workers = new Map<string, PluginWorkerInstance>()
  private readonly logs = new Map<string, PluginLogEntry[]>()
  private readonly now: () => number

  private safeMode: boolean
  private safeModeReason?: string
  private workerGeneration = 0
  private readonly pluginLifecycleChains = new Map<string, Promise<void>>()
  private readonly pendingActivations = new Map<string, Promise<void>>()
  private staticCatalogPromise: Promise<void> | null = null
  private staticCatalogPrepared = false
  private disposed = false
  private registryWasQuarantined = false
  private bundledInitialized = false
  private pendingBundledInitialized = false
  private dismissedBundled: Record<string, DismissedBundledRecord> = {}
  private bundledEnabledOverrides: Record<string, boolean> = {}
  private readonly pendingVerifyingBundled = new Map<string, PendingVerifyingBundledEntry>()
  private readonly trackedStagedDirs = new Set<string>()
  private coreBootCommitted: boolean
  private bundledCatalog: BundledManifestEntry[] = []
  private readonly bundledCatalogById = new Map<string, BundledManifestEntry>()

  constructor(private readonly options: PluginManagerOptions) {
    this.now = options.now ?? Date.now
    this.safeMode = Boolean(options.safeMode)
    this.safeModeReason = options.safeModeReason
    this.coreBootCommitted = options.coreBootContext?.phase !== 'verifying'
    this.pluginsRoot = path.join(options.userDataDir, 'plugins')
    this.installedRoot = path.join(this.pluginsRoot, 'installed')
    this.stagingRoot = path.join(this.pluginsRoot, 'staging')
    this.dataRoot = path.join(this.pluginsRoot, 'data')
    this.platformHost = options.platformHost ?? new PlatformHostRouter({
      networkBridge: options.networkBridge,
      toolsBridge: options.toolsBridge,
    })
    this.bindPlatformHostTransport()
    this.registryStore = new PrivateJsonStore<PluginRegistryFile>(options.userDataDir, 'plugins/registry.json')
    this.pendingStagingStore = new PrivateJsonStore<PendingBundledStagingFile>(
      options.userDataDir,
      'plugins/pending-bundled-staging.json',
    )
    this.pendingStagingFilePath = path.join(this.pluginsRoot, 'pending-bundled-staging.json')
    this.loadRegistryFromDisk()
    this.loadBundledCatalog(false)
    if (!this.safeMode && this.options.bundledPluginsDir) {
      this.platformHost.deferCatalogReady()
    } else {
      this.staticCatalogPrepared = true
      this.platformHost.markCatalogPrepared()
    }
  }

  private bindPlatformHostTransport(): void {
    this.platformHost.bindTransport({
      activatePlugin: (pluginId) => this.ensurePluginActivated(pluginId),
      callPlatform: (pluginId, generation, platformId, operation, args, signal, timeoutMs) =>
        this.callPlatformWorker(pluginId, generation, platformId, operation, args, signal, timeoutMs),
      openDanmakuSession: (pluginId, generation, platformId, sessionId, room) =>
        this.sendPlatformControl(
          pluginId,
          generation,
          'platform-danmaku-open',
          { platformId, sessionId, room },
          this.options.danmakuOpenTimeoutMs ?? 15_000,
        ),
      closeDanmakuSession: async (pluginId, generation, platformId, sessionId) => {
        await this.sendPlatformControl(pluginId, generation, 'platform-danmaku-close', { platformId, sessionId }, 3_000)
      },
      queryDanmakuSession: (pluginId, generation, platformId, sessionId, kind, args, timeoutMs) =>
        this.sendPlatformControl(pluginId, generation, 'platform-danmaku-query', { platformId, sessionId, kind, args }, timeoutMs),
    })
  }

  private resolveInstalledRelativeDir(relPath: string): string | null {
    if (typeof relPath !== 'string' || !relPath.trim() || CONTROL_CHAR_RE.test(relPath)) return null
    if (path.isAbsolute(relPath) || relPath.includes(':')) return null
    const normalized = normalizeRelPosix(relPath)
    if (!normalized) return null
    const segments = normalized.split('/')
    if (segments.some(seg => !seg || seg === '.' || seg === '..')) return null
    const base = path.resolve(this.installedRoot)
    const full = path.resolve(base, ...segments)
    const rel = path.relative(base, full)
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null
    return full
  }

  private parseStoredPluginRecord(raw: unknown): InstalledPluginRecord | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    const item = raw as Partial<InstalledPluginRecord>
    if (typeof item.id !== 'string' || !item.id || typeof item.path !== 'string' || !item.path) return null
    const source: PluginSourceKind = item.source === 'dev' ? 'dev' : 'installed'
    if (source === 'installed' && !this.resolveInstalledRelativeDir(item.path)) return null
    const origin: PluginOriginKind = item.origin === 'bundled' || item.origin === 'user' || item.origin === 'dev'
      ? item.origin
      : (source === 'dev' ? 'dev' : 'user')
    return {
      id: item.id,
      source,
      path: source === 'installed' ? normalizeRelPosix(item.path) : item.path,
      enabled: Boolean(item.enabled),
      installedAt: typeof item.installedAt === 'number' ? item.installedAt : this.now(),
      updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : this.now(),
      origin,
      ...(typeof item.bundledVersion === 'string' && item.bundledVersion ? { bundledVersion: item.bundledVersion } : {}),
      ...(typeof item.packageSha256 === 'string' && BUNDLED_SHA256_RE.test(item.packageSha256) ? { packageSha256: item.packageSha256 } : {}),
    }
  }

  private collectRetainedInstallDirs(): { readonly all: string[]; readonly dev: string[] } {
    const all: string[] = []
    const dev: string[] = []
    for (const entry of this.plugins.values()) {
      // Protect BOTH installed AND active dev directories so taking over a plugin from a path
      // inside `plugins/installed/` can NEVER prune the user's selected dev directory!
      all.push(entry.rootDir)
      if (entry.record.source === 'dev') dev.push(entry.rootDir)
    }
    for (const pending of this.pendingVerifyingBundled.values()) {
      if (pending.previousDiskRecord && pending.previousDiskRecord.source === 'installed') {
        const prevAbs = this.resolveInstalledRelativeDir(pending.previousDiskRecord.path)
        if (prevAbs) all.push(prevAbs)
      }
      const stagedAbs = this.resolveInstalledRelativeDir(pending.stagedDir)
      if (stagedAbs) all.push(stagedAbs)
    }
    return { all, dev }
  }

  private allocateUniqueVersionedInstallDir(pluginId: string, version: string, sha256: string): {
    relInstallPath: string
    finalDir: string
  } {
    for (let attempt = 0; attempt < 16; attempt++) {
      const relInstallPath = makeVersionedInstallRelPath(pluginId, version, sha256)
      const finalDir = path.join(this.installedRoot, ...relInstallPath.split('/'))
      if (!fs.existsSync(finalDir) && !this.isInstallDirProtected(finalDir)) {
        return { relInstallPath, finalDir }
      }
    }
    throw new PluginManagerError('invalid-archive', '无法分配唯一的插件安装目录')
  }

  private savePendingStagingFile(): void {
    const ctx = this.options.coreBootContext
    if (!ctx || this.trackedStagedDirs.size === 0) {
      this.clearPendingStagingFile()
      return
    }
    this.pendingStagingStore.save({
      version: 1,
      coreVersion: ctx.version,
      activeSlot: ctx.activeSlot,
      stagedDirs: [...this.trackedStagedDirs],
    })
  }

  private clearPendingStagingFile(): void {
    this.trackedStagedDirs.clear()
    try {
      if (fs.existsSync(this.pendingStagingFilePath)) {
        fs.rmSync(this.pendingStagingFilePath, { force: true })
      }
    } catch {
      // Best-effort cleanup of sibling staging file.
    }
  }

  private pruneOrphanedPendingStagingOnBoot(): void {
    let raw: unknown
    try {
      raw = this.pendingStagingStore.load()
    } catch {
      this.clearPendingStagingFile()
      return
    }
    if (raw === undefined) return
    const candidates: string[] = []
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const parsed = raw as Partial<PendingBundledStagingFile>
      if (parsed.version === 1 && Array.isArray(parsed.stagedDirs)) {
        for (const rel of parsed.stagedDirs) {
          if (typeof rel === 'string' && this.resolveInstalledRelativeDir(rel)) {
            candidates.push(normalizeRelPosix(rel))
          }
        }
      }
    }
    this.clearPendingStagingFile()
    for (const relPath of candidates) {
      this.pruneUnreferencedInstallDir(relPath)
    }
  }

  private isInstallDirProtected(candidateAbs: string): boolean {
    const candNorm = normalizeComparableFsPath(candidateAbs)
    const { all, dev } = this.collectRetainedInstallDirs()
    for (const retainedAbs of all) {
      if (normalizeComparableFsPath(retainedAbs) === candNorm) return true
    }
    for (const devAbs of dev) {
      if (isStrictSubPath(devAbs, candidateAbs) || isStrictSubPath(candidateAbs, devAbs)) return true
    }
    return false
  }

  private pruneUnreferencedInstallDir(relPath: string): void {
    const targetAbs = this.resolveInstalledRelativeDir(relPath)
    if (!targetAbs || !fs.existsSync(targetAbs)) return
    const { all: protectedDirs, dev: devDirs } = this.collectRetainedInstallDirs()
    const targetNorm = normalizeComparableFsPath(targetAbs)
    // Never delete or partially prune any directory that overlaps with an active dev directory!
    for (const devAbs of devDirs) {
      if (
        normalizeComparableFsPath(devAbs) === targetNorm
        || isStrictSubPath(devAbs, targetAbs)
        || isStrictSubPath(targetAbs, devAbs)
      ) {
        return
      }
    }
    for (const protectedAbs of protectedDirs) {
      if (normalizeComparableFsPath(protectedAbs) === targetNorm || isStrictSubPath(protectedAbs, targetAbs)) {
        return
      }
    }
    const protectedInside = protectedDirs.filter(protectedAbs => isStrictSubPath(targetAbs, protectedAbs))
    if (protectedInside.length > 0) {
      // Legacy unversioned `<id>` directory containing a new `<id>/<ver>-<sha8>-<nonce8>` child:
      // prune only legacy sibling entries without removing any active or retained child directory.
      try {
        for (const child of fs.readdirSync(targetAbs)) {
          const childAbs = path.join(targetAbs, child)
          const childNorm = normalizeComparableFsPath(childAbs)
          const keep = protectedInside.some(p =>
            normalizeComparableFsPath(p) === childNorm || isStrictSubPath(childAbs, p),
          )
          if (!keep) {
            try { fs.rmSync(childAbs, { recursive: true, force: true }) } catch { /* Best-effort legacy prune. */ }
          }
        }
      } catch { /* Best-effort legacy prune. */ }
      return
    }
    try { fs.rmSync(targetAbs, { recursive: true, force: true }) } catch { /* Best-effort prune. */ }
    const parentAbs = path.dirname(targetAbs)
    const installedNorm = normalizeComparableFsPath(this.installedRoot)
    if (
      normalizeComparableFsPath(parentAbs) !== installedNorm
      && isStrictSubPath(this.installedRoot, parentAbs)
      && !this.isInstallDirProtected(parentAbs)
    ) {
      try {
        if (fs.existsSync(parentAbs) && fs.readdirSync(parentAbs).length === 0) {
          fs.rmdirSync(parentAbs)
        }
      } catch { /* Best-effort empty parent cleanup. */ }
    }
  }

  private quarantineCorruptRegistry(message: string): void {
    this.registryStore.quarantineCorrupt(this.now())
    this.registryWasQuarantined = true
    this.bundledInitialized = false
    this.pendingBundledInitialized = false
    this.dismissedBundled = {}
    this.bundledEnabledOverrides = {}
    this.pendingVerifyingBundled.clear()
    this.clearPendingStagingFile()
    this.appendLog('host', 'warn', message)
    try {
      this.saveRegistry()
    } catch {
      // Best-effort persistence of recovery marker; never crash constructor on read-only storage.
    }
  }

  private loadRegistryFromDisk(): void {
    let raw: unknown
    try {
      raw = this.registryStore.load()
    } catch {
      this.quarantineCorruptRegistry('插件注册表损坏，已备份原文件并重置')
      return
    }
    if (raw === undefined) return
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      this.quarantineCorruptRegistry('插件注册表格式异常，已备份原文件并重置')
      return
    }
    const parsed = raw as Partial<PluginRegistryFile>
    if (parsed.version !== 1 || !Array.isArray(parsed.plugins)) {
      this.quarantineCorruptRegistry('插件注册表版本或结构异常，已备份原文件并重置')
      return
    }
    this.bundledInitialized = parsed.bundledInitialized === true
    this.registryWasQuarantined = parsed.registryRecovered === true
    if (parsed.dismissedBundled && typeof parsed.dismissedBundled === 'object' && !Array.isArray(parsed.dismissedBundled)) {
      const nextDismissed: Record<string, DismissedBundledRecord> = {}
      for (const [id, entry] of Object.entries(parsed.dismissedBundled)) {
        if (!BUNDLED_PLUGIN_ID_RE.test(id) || !entry || typeof entry !== 'object' || Array.isArray(entry)) continue
        const rec = entry as Partial<DismissedBundledRecord>
        if (typeof rec.dismissedAt === 'number' && typeof rec.version === 'string' && rec.version) {
          nextDismissed[id] = { dismissedAt: rec.dismissedAt, version: rec.version }
        }
      }
      this.dismissedBundled = nextDismissed
    }
    if (parsed.bundledEnabledOverrides && typeof parsed.bundledEnabledOverrides === 'object' && !Array.isArray(parsed.bundledEnabledOverrides)) {
      const nextOverrides: Record<string, boolean> = {}
      for (const [id, val] of Object.entries(parsed.bundledEnabledOverrides)) {
        if (!BUNDLED_PLUGIN_ID_RE.test(id) || typeof val !== 'boolean') continue
        nextOverrides[id] = val
      }
      this.bundledEnabledOverrides = nextOverrides
    }
    for (const item of parsed.plugins) {
      const record = this.parseStoredPluginRecord(item)
      if (!record) continue
      const rootDir = record.source === 'dev'
        ? path.resolve(record.path)
        : this.resolveInstalledRelativeDir(record.path)!
      const entry = this.inspectPluginEntry(record, rootDir, 1)
      this.plugins.set(record.id, entry)
      // Reserve declared platforms synchronously at boot BEFORE start() / worker ready!
      // Lazy backend-only platform plugins start `'dormant'` (0 worker fork); eager plugins start
      // `'activating'`. Keep broken enabled plugins in `'failed'` so core NEVER silently falls back.
      if (!this.safeMode && entry.record.enabled && entry.manifest?.platforms?.length) {
        try {
          if (entry.status === 'error' || !entry.manifest.backend) {
            this.platformHost.beginPluginActivation(entry.record.id, 0, entry.manifest.platforms)
            this.platformHost.completePluginActivation(
              entry.record.id,
              0,
              false,
              entry.lastError ?? '插件后端入口缺失或不可用',
            )
          } else if (isLazyPlatformPlugin(entry.manifest)) {
            this.platformHost.reserveDormantPlatforms(entry.record.id, entry.manifest.platforms)
          } else {
            this.platformHost.beginPluginActivation(entry.record.id, 0, entry.manifest.platforms)
          }
        } catch (error) {
          if (error instanceof PlatformConflictError) {
            entry.record.enabled = false
            entry.status = 'error'
            entry.lastError = error.message
            this.appendLog(entry.record.id, 'error', `启动时平台声明冲突: ${error.message}`)
          } else {
            throw error
          }
        }
      }
    }
  }

  /**
   * Build the committed on-disk plugin records for `registry.json`.
   * Any bundled install/upgrade staged only in memory during `coreBootContext.phase === 'verifying'`
   * is kept OUT of `registry.json` until `commitPendingBundledTx()`, so even a pre-Track-2 Slot A
   * core rolling back on crash reads 100% intact committed records while preserving user toggles.
   */
  private buildDiskRegistryRecords(): InstalledPluginRecord[] {
    const records: InstalledPluginRecord[] = []
    for (const entry of this.plugins.values()) {
      const pending = this.pendingVerifyingBundled.get(entry.record.id)
      if (!pending) {
        records.push(entry.record)
        continue
      }
      if (!pending.previousDiskRecord) {
        // Brand-new bundled plugin staged only during verifying: omit from registry.json until commit!
        continue
      }
      // Upgraded bundled plugin during verifying: keep Slot A's committed path/version on disk,
      // while persisting any explicit user enabled toggle made during verifying!
      records.push({
        ...pending.previousDiskRecord,
        enabled: pending.userToggledEnabled !== undefined ? pending.userToggledEnabled : pending.previousDiskRecord.enabled,
        ...(pending.userToggledEnabled !== undefined ? { updatedAt: entry.record.updatedAt } : {}),
      })
    }
    return records
  }

  private saveRegistry(): void {
    const records = this.buildDiskRegistryRecords()
    const dismissedKeys = Object.keys(this.dismissedBundled)
    const overrideKeys = Object.keys(this.bundledEnabledOverrides)
    const payload: PluginRegistryFile = {
      version: 1,
      plugins: records,
      ...(this.bundledInitialized ? { bundledInitialized: true } : {}),
      ...(dismissedKeys.length > 0 ? { dismissedBundled: this.dismissedBundled } : {}),
      ...(overrideKeys.length > 0 ? { bundledEnabledOverrides: this.bundledEnabledOverrides } : {}),
      ...(this.registryWasQuarantined ? { registryRecovered: true } : {}),
    }
    this.registryStore.save(payload)
  }

  private loadBundledCatalog(logWarnings: boolean): { present: boolean; valid: boolean; entries: BundledManifestEntry[] } {
    this.bundledCatalog = []
    this.bundledCatalogById.clear()
    const dir = this.options.bundledPluginsDir
    if (!dir) return { present: false, valid: false, entries: [] }
    const manifestPath = path.join(dir, 'manifest.json')
    let text: string
    try {
      // ASAR-safe read: never use openSync/lstatSync physical-descriptor checks on bundled assets.
      text = fs.readFileSync(manifestPath, 'utf8')
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      if (code !== 'ENOENT' && logWarnings) {
        this.appendLog('host', 'warn', `读取预装插件清单失败: ${error instanceof Error ? error.message : String(error)}`)
      }
      return { present: false, valid: false, entries: [] }
    }
    let raw: unknown
    try {
      raw = JSON.parse(text) as unknown
    } catch {
      if (logWarnings) this.appendLog('host', 'warn', '预装插件清单 manifest.json 不是有效 JSON，已忽略')
      return { present: true, valid: false, entries: [] }
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      if (logWarnings) this.appendLog('host', 'warn', '预装插件清单 manifest.json 格式无效，已忽略')
      return { present: true, valid: false, entries: [] }
    }
    const obj = raw as { schemaVersion?: unknown; plugins?: unknown }
    if (obj.schemaVersion !== 1 || !Array.isArray(obj.plugins)) {
      if (logWarnings) this.appendLog('host', 'warn', '预装插件清单版本或结构无效，已忽略')
      return { present: true, valid: false, entries: [] }
    }
    const seenIds = new Set<string>()
    for (const rawItem of obj.plugins) {
      if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
        if (logWarnings) this.appendLog('host', 'warn', '预装插件清单包含无效条目，已跳过')
        continue
      }
      const item = rawItem as Record<string, unknown>
      const id = typeof item.id === 'string' ? item.id : ''
      if (!BUNDLED_PLUGIN_ID_RE.test(id)) {
        if (logWarnings) this.appendLog('host', 'warn', `预装插件清单包含非法插件 ID: ${String(item.id)}`)
        continue
      }
      if (FORBIDDEN_BUNDLED_PLUGIN_IDS.has(id)) {
        if (logWarnings) this.appendLog(id, 'warn', `已拒绝禁止随包预装的插件 ID: ${id}`)
        continue
      }
      if (seenIds.has(id)) {
        if (logWarnings) this.appendLog(id, 'warn', `预装插件清单包含重复插件 ID: ${id}，已忽略重复项`)
        continue
      }
      const slug = typeof item.slug === 'string' ? item.slug : ''
      const name = typeof item.name === 'string' ? item.name.trim() : ''
      const version = typeof item.version === 'string' ? item.version : ''
      const file = typeof item.file === 'string' ? item.file : ''
      const sha256 = typeof item.sha256 === 'string' ? item.sha256 : ''
      const bytes = item.bytes
      if (
        !BUNDLED_SLUG_RE.test(slug)
        || !name || name.length > 64 || CONTROL_CHAR_RE.test(name)
        || !parsePluginSemver(version)
        || !BUNDLED_FILE_RE.test(file)
        || file.includes('..')
        || WINDOWS_RESERVED_BASENAME_RE.test(file)
        || path.basename(file) !== file
        || !BUNDLED_SHA256_RE.test(sha256)
        || typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 22 || bytes > MAX_PACKAGE_ARCHIVE_BYTES
      ) {
        if (logWarnings) this.appendLog(id, 'warn', `预装插件条目字段校验失败，已跳过: ${id}`)
        continue
      }
      seenIds.add(id)
      const validated: BundledManifestEntry = { slug, id, name, version, file, sha256, bytes }
      this.bundledCatalog.push(validated)
      this.bundledCatalogById.set(id, validated)
    }
    return { present: true, valid: true, entries: this.bundledCatalog }
  }

  private readAndVerifyBundledPackage(entry: BundledManifestEntry): { archive: Buffer; sha256: string; manifest: PluginManifest } {
    const dir = this.options.bundledPluginsDir
    if (!dir) throw new PluginManagerError('invalid-archive', '未配置预装插件目录')
    const packagePath = path.join(dir, entry.file)
    let archive: Buffer
    try {
      // ASAR-safe buffer read: avoids openSync/lstatSync checks that break inside app.asar.
      archive = fs.readFileSync(packagePath)
    } catch {
      throw new PluginManagerError('invalid-archive', `未找到预装插件包文件: ${entry.file}`)
    }
    if (archive.length !== entry.bytes || archive.length < 22 || archive.length > MAX_PACKAGE_ARCHIVE_BYTES) {
      throw new PluginManagerError('invalid-archive', `预装插件包体积校验失败: ${entry.file}`)
    }
    const actualSha256 = createHash('sha256').update(archive).digest('hex')
    if (actualSha256 !== entry.sha256) {
      throw new PluginManagerError('invalid-archive', `预装插件包 SHA-256 校验失败: ${entry.file}`)
    }
    const manifest = inspectPluginZipManifest(archive)
    if (manifest.id !== entry.id || manifest.version !== entry.version) {
      throw new PluginManagerError('invalid-manifest', `预装插件包清单与 manifest.json 不匹配: ${entry.id}`)
    }
    return { archive, sha256: actualSha256, manifest }
  }

  /**
   * Commit a verified Windows A/B core boot's deferred bundled plugin changes into `registry.json`
   * (serialized inside each plugin's per-ID lifecycle queue so concurrent user actions are preserved),
   * clear `pending-bundled-staging.json`, and prune old unreferenced immutable directories.
   */
  async commitPendingBundledTx(): Promise<void> {
    this.coreBootCommitted = true
    const pendingIds = [...this.pendingVerifyingBundled.keys()]
    const hadPendingInitialized = this.pendingBundledInitialized
    const pruneCandidates: string[] = [...this.trackedStagedDirs]

    for (const pluginId of pendingIds) {
      await this.enqueuePluginLifecycle(pluginId, async () => {
        const pending = this.pendingVerifyingBundled.get(pluginId)
        if (!pending) return
        const live = this.plugins.get(pluginId)
        const liveMatchesStaged = Boolean(
          live
          && live.record.source === 'installed'
          && normalizeRelPosix(live.record.path) === normalizeRelPosix(pending.stagedDir),
        )
        const prevOverride = Object.hasOwn(this.bundledEnabledOverrides, pluginId)
          ? this.bundledEnabledOverrides[pluginId]
          : undefined
        this.pendingVerifyingBundled.delete(pluginId)
        try {
          if (liveMatchesStaged) {
            delete this.bundledEnabledOverrides[pluginId]
            this.saveRegistry()
            if (pending.previousDiskRecord?.source === 'installed') {
              pruneCandidates.push(pending.previousDiskRecord.path)
            }
          } else {
            pruneCandidates.push(pending.stagedDir)
            if (pending.previousDiskRecord?.source === 'installed') {
              pruneCandidates.push(pending.previousDiskRecord.path)
            }
          }
        } catch (error) {
          this.pendingVerifyingBundled.set(pluginId, pending)
          if (prevOverride !== undefined) this.bundledEnabledOverrides[pluginId] = prevOverride
          throw error
        }
      })
    }

    if (hadPendingInitialized && this.pendingVerifyingBundled.size === 0) {
      this.pendingBundledInitialized = false
      if (!this.bundledInitialized && !this.registryWasQuarantined) {
        this.bundledInitialized = true
        this.saveRegistry()
      }
    }

    if (this.pendingVerifyingBundled.size === 0) {
      this.clearPendingStagingFile()
      for (const relPath of pruneCandidates) {
        this.pruneUnreferencedInstallDir(relPath)
      }
      if (pendingIds.length > 0 || hadPendingInitialized) {
        const ctx = this.options.coreBootContext
        this.appendLog(
          'host',
          'info',
          `核心更新健康提交完成${ctx ? ` (${ctx.activeSlot}@${ctx.version})` : ''}，已持久化预装插件状态并清理旧目录`,
        )
      }
    }
  }

  /** Synchronize bundled `.fy` plugins from `bundledPluginsDir` following the rollback-safe lifecycle state machine. */
  async syncBundledPlugins(options?: { readonly startWorkers?: boolean }): Promise<void> {
    if (this.disposed || this.safeMode) return
    const startWorkers = options?.startWorkers ?? true

    // Prune any orphaned staged directories left over from an uncommitted/crashed verifying boot.
    this.pruneOrphanedPendingStagingOnBoot()
    if (this.disposed || this.safeMode) return

    const catalog = this.loadBundledCatalog(true)
    if (!catalog.present) return

    if (this.registryWasQuarantined) {
      this.appendLog('host', 'warn', '插件注册表曾从损坏备份恢复，已暂停自动恢复预装插件，请前往「设置 > 插件」手动恢复')
      this.publishState()
      return
    }

    const deferVerifyingPersist = !this.coreBootCommitted && this.options.coreBootContext?.phase === 'verifying'
    let anyStateMutated = false
    for (const entry of catalog.entries) {
      if (this.disposed || this.safeMode) break
      await this.enqueuePluginLifecycle(entry.id, async () => {
        if (this.disposed || this.safeMode) return
        if (Object.hasOwn(this.dismissedBundled, entry.id)) return

        const existing = this.plugins.get(entry.id)
        if (existing?.record.source === 'dev') return

        let shouldInstall = false
        if (!existing) {
          shouldInstall = true
        } else {
          const existingVersion = existing.manifest?.version ?? existing.record.bundledVersion
          if (!existingVersion) {
            // Broken user plugin with unknown version: never clobber blindly.
            return
          }
          const cmp = comparePluginSemver(entry.version, existingVersion)
          if (cmp < 0) {
            // User installed a newer hotfix: NEVER downgrade!
            return
          }
          if (cmp === 0) {
            const manifestFile = resolveInsidePluginRoot(existing.rootDir, 'plugin.json')
            const healthyOnDisk = Boolean(
              manifestFile
              && fs.existsSync(existing.rootDir)
              && isRegularFile(manifestFile)
              && existing.status !== 'error',
            )
            if (healthyOnDisk) return
            shouldInstall = true
          } else {
            shouldInstall = true
          }
        }

        if (!shouldInstall) return

        try {
          const verified = this.readAndVerifyBundledPackage(entry)
          const initialEnabled = Object.hasOwn(this.bundledEnabledOverrides, entry.id)
            ? this.bundledEnabledOverrides[entry.id]!
            : true
          await this.installVerifiedPackageWithinLifecycle({
            archive: verified.archive,
            sha256: verified.sha256,
            origin: 'bundled',
            bundledVersion: entry.version,
            defaultEnabled: initialEnabled,
            startWorker: startWorkers,
            deferVerifyingPersist: deferVerifyingPersist && !this.coreBootCommitted,
            clearDismissedOnCommit: false,
            detachPendingVerifying: false,
            allowPlatformConflictDegrade: true,
          })
          anyStateMutated = true
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          this.appendLog(entry.id, 'error', `预装插件同步失败，已跳过: ${message}`)
        }
      })
    }

    if (!this.bundledInitialized) {
      if (deferVerifyingPersist && !this.coreBootCommitted) {
        this.pendingBundledInitialized = true
      } else {
        this.bundledInitialized = true
        this.saveRegistry()
        anyStateMutated = true
      }
    }

    if (this.coreBootCommitted && (this.pendingVerifyingBundled.size > 0 || this.pendingBundledInitialized)) {
      await this.commitPendingBundledTx()
    }

    if (anyStateMutated) {
      this.publishState()
    }
  }

  /**
   * Explicitly restore one or all dismissed/missing bundled plugins.
   * Single-ID restore preserves the global `registryRecovered` lock so other uninstalled plugins
   * never auto-resurrect on restart; only batch restore (`pluginId === undefined`) clears it.
   */
  async restoreBundledPlugins(pluginId?: string): Promise<PluginRestoreBundledResult> {
    this.ensureAlive()
    if (this.options.douyuBridge?.hasActiveWrites()) {
      throw new PluginManagerError('plugin-write-busy', '当前有正在进行的写入操作，请等待完成后再恢复预装插件')
    }
    const catalog = this.loadBundledCatalog(true)

    let targets: BundledManifestEntry[]
    if (pluginId !== undefined) {
      const found = this.bundledCatalogById.get(pluginId)
      if (!found) {
        throw new PluginManagerError('plugin-not-found', '未找到对应的官方预装插件')
      }
      targets = [found]
    } else {
      targets = [...this.bundledCatalog]
    }

    const restored: string[] = []
    const skipped: string[] = []
    const failed: PluginRestoreBundledFailure[] = []

    for (const entry of targets) {
      if (this.disposed) break
      await this.enqueuePluginLifecycle(entry.id, async () => {
        if (this.disposed) return
        const existing = this.plugins.get(entry.id)
        const clearDismissedIfPresent = (): boolean => {
          if (!Object.hasOwn(this.dismissedBundled, entry.id)) return true
          const prevDismissed = this.dismissedBundled[entry.id]!
          delete this.dismissedBundled[entry.id]
          try {
            this.saveRegistry()
            return true
          } catch (error) {
            this.dismissedBundled[entry.id] = prevDismissed
            const message = error instanceof Error ? error.message : String(error)
            failed.push({ id: entry.id, message })
            this.appendLog(entry.id, 'error', `清除预装插件忽略标记失败: ${message}`)
            return false
          }
        }
        if (existing?.record.source === 'dev') {
          if (clearDismissedIfPresent()) skipped.push(entry.id)
          return
        }
        if (existing) {
          const existingVersion = existing.manifest?.version ?? existing.record.bundledVersion
          if (existingVersion) {
            const cmp = comparePluginSemver(entry.version, existingVersion)
            if (cmp < 0) {
              // Never downgrade a newer user hotfix!
              if (clearDismissedIfPresent()) skipped.push(entry.id)
              return
            }
            if (cmp === 0) {
              const manifestFile = resolveInsidePluginRoot(existing.rootDir, 'plugin.json')
              const healthyOnDisk = Boolean(
                manifestFile
                && fs.existsSync(existing.rootDir)
                && isRegularFile(manifestFile)
                && existing.status !== 'error',
              )
              if (healthyOnDisk) {
                if (clearDismissedIfPresent()) skipped.push(entry.id)
                return
              }
            }
          }
        }

        try {
          const verified = this.readAndVerifyBundledPackage(entry)
          await this.installVerifiedPackageWithinLifecycle({
            archive: verified.archive,
            sha256: verified.sha256,
            origin: 'bundled',
            bundledVersion: entry.version,
            defaultEnabled: true,
            startWorker: !this.safeMode && !isLazyPlatformPlugin(verified.manifest),
            deferVerifyingPersist: false,
            clearDismissedOnCommit: true,
            detachPendingVerifying: true,
            allowPlatformConflictDegrade: false,
          })
          restored.push(entry.id)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          failed.push({ id: entry.id, message })
          this.appendLog(entry.id, 'error', `恢复预装插件失败: ${message}`)
        }
      })
    }

    // ONLY batch restore ("恢复全部预装插件") clears the global quarantined recovery lock,
    // and ONLY when a valid non-empty bundled manifest was loaded and the batch did not completely fail.
    if (pluginId === undefined) {
      const hasValidCatalog = catalog.present && catalog.valid && targets.length > 0
      const totalFailure = targets.length > 0 && restored.length === 0 && skipped.length === 0 && failed.length > 0
      if (hasValidCatalog && !totalFailure) {
        let needSave = false
        if (this.registryWasQuarantined) {
          this.registryWasQuarantined = false
          needSave = true
        }
        if (!this.bundledInitialized) {
          this.bundledInitialized = true
          needSave = true
        }
        if (needSave) {
          this.saveRegistry()
        }
      }
    }

    this.publishState()
    return {
      snapshot: this.snapshot(),
      restored,
      skipped,
      failed,
    }
  }

  private inspectPluginEntry(
    record: InstalledPluginRecord,
    rootDir: string,
    generation: number,
    previous?: ManagedPlugin,
  ): ManagedPlugin {
    const crashTimestamps = previous?.crashTimestamps ?? []
    const restartTimer = previous?.restartTimer ?? null
    const hostState: PluginHostProcessState = previous?.hostState ?? 'idle'
    const hostError = previous?.hostError
    let parsedManifest: PluginManifest | null = null
    try {
      const manifestPath = resolveInsidePluginRoot(rootDir, 'plugin.json')
      if (!manifestPath || !isRegularFile(manifestPath)) {
        throw new PluginManifestError('missing-manifest', '目录中未找到 plugin.json')
      }
      const manifestRaw = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as unknown
      const manifest = parsePluginManifest(manifestRaw)
      if (manifest.id !== record.id) {
        throw new PluginManifestError('id-mismatch', `插件 ID 不匹配 (${manifest.id} !== ${record.id})`)
      }
      parsedManifest = manifest
      if (manifest.backend) {
        const backendAbs = resolveInsidePluginRoot(rootDir, manifest.backend)
        if (!backendAbs || !isRegularFile(backendAbs)) {
          throw new PluginManifestError('missing-entry', `缺少后端入口文件: ${manifest.backend}`)
        }
      }
      if (manifest.frontend) {
        const frontendAbs = resolveInsidePluginRoot(rootDir, manifest.frontend)
        if (!frontendAbs || !isRegularFile(frontendAbs)) {
          throw new PluginManifestError('missing-entry', `缺少前端入口文件: ${manifest.frontend}`)
        }
      }
      for (const css of manifest.styles ?? []) {
        const cssAbs = resolveInsidePluginRoot(rootDir, css)
        if (!cssAbs || !isRegularFile(cssAbs)) {
          throw new PluginManifestError('missing-entry', `缺少样式文件: ${css}`)
        }
      }
      return {
        record,
        rootDir,
        manifest,
        status: record.enabled && !this.safeMode ? 'enabled' : 'disabled',
        generation,
        hostState: manifest.backend ? hostState : 'idle',
        ...(hostError ? { hostError } : {}),
        crashTimestamps,
        restartTimer,
      }
    } catch (error) {
      return {
        record,
        rootDir,
        manifest: parsedManifest,
        status: 'error',
        generation,
        hostState: 'idle',
        crashTimestamps,
        restartTimer,
        lastError: error instanceof Error ? error.message : String(error),
      }
    }
  }

  /**
   * Seed bundled `.fy` plugins and reserve static manifest platform ownership WITHOUT spawning
   * any lazy platform UtilityProcess workers. Safe to await before opening windows or releasing
   * background monitors; idempotent and single-flight.
   */
  async prepareStaticCatalog(): Promise<void> {
    if (this.staticCatalogPromise) return this.staticCatalogPromise
    const promise = (async () => {
      try {
        if (!this.disposed && !this.safeMode) {
          await this.syncBundledPlugins({ startWorkers: false })
        }
        if (this.disposed) {
          this.platformHost.markCatalogFailed('插件服务已关闭')
          return
        }
        this.staticCatalogPrepared = true
        this.platformHost.markCatalogPrepared()
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.appendLog('host', 'error', `预装插件静态目录初始化失败: ${message}`)
        this.platformHost.markCatalogFailed(`平台插件目录初始化失败：${message}`)
        throw error
      }
    })()
    this.staticCatalogPromise = promise
    return promise
  }

  /** Wait until static bundled catalog seeding settles (returns explicit ok / timeout / aborted / failed). */
  async whenStaticCatalogPrepared(signal?: AbortSignal): Promise<CatalogPreparedResult> {
    if (this.staticCatalogPrepared && this.platformHost.isCatalogPrepared()) {
      return { ok: true }
    }
    return this.platformHost.whenCatalogPrepared(signal)
  }

  /** Synchronize bundled plugins and activate ONLY eager enabled backend plugins on boot (lazy platform plugins stay `'dormant'`). */
  async start(): Promise<void> {
    await this.prepareStaticCatalog()
    if (this.disposed || this.safeMode) {
      this.publishState()
      return
    }
    const eagerBackends = this.enabledBackendPlugins().filter(entry => !isLazyPlatformPlugin(entry.manifest))
    if (eagerBackends.length === 0) {
      this.publishState()
      return
    }
    await Promise.all(eagerBackends.map(entry =>
      this.enqueuePluginLifecycle(entry.record.id, async () => {
        const latest = this.plugins.get(entry.record.id)
        if (!latest || !latest.record.enabled || !latest.manifest?.backend || latest.status === 'error') return
        await this.ensurePluginWorkerRunning(latest, false)
      }),
    ))
    this.publishState()
  }

  /**
   * Single-flight on-demand worker activation for a dormant backend plugin.
   * Multiple concurrent callers share strictly one worker fork and one activation promise.
   */
  private ensurePluginActivated(pluginId: string): Promise<void> {
    const existingFlight = this.pendingActivations.get(pluginId)
    if (existingFlight) return existingFlight
    const entry = this.plugins.get(pluginId)
    if (
      this.disposed
      || this.safeMode
      || !entry
      || !entry.record.enabled
      || !entry.manifest?.backend
      || entry.status === 'error'
      || entry.hostState === 'faulted'
    ) {
      return Promise.resolve()
    }
    const existingWorker = this.workers.get(pluginId)
    if (existingWorker && entry.hostState === 'running' && !existingWorker.exited) {
      return Promise.resolve()
    }
    const promise = this.enqueuePluginLifecycle(pluginId, async () => {
      const latest = this.plugins.get(pluginId)
      if (
        this.disposed
        || this.safeMode
        || !latest
        || !latest.record.enabled
        || !latest.manifest?.backend
        || latest.status === 'error'
        || latest.hostState === 'faulted'
      ) {
        return
      }
      await this.ensurePluginWorkerRunning(latest, false)
    }).finally(() => {
      if (this.pendingActivations.get(pluginId) === promise) {
        this.pendingActivations.delete(pluginId)
      }
    })
    this.pendingActivations.set(pluginId, promise)
    return promise
  }

  private computeAggregateHostState(): { hostState: PluginHostProcessState; hostError?: string; crashCount: number } {
    const activeBackends = [...this.plugins.values()].filter(
      entry => entry.record.enabled && Boolean(entry.manifest?.backend) && entry.status !== 'error',
    )
    let crashCount = 0
    for (const entry of this.plugins.values()) {
      crashCount += entry.crashTimestamps.length
    }
    if (this.safeMode || activeBackends.length === 0) {
      return { hostState: 'idle', crashCount }
    }
    const running = activeBackends.filter(e => e.hostState === 'running')
    const restarting = activeBackends.filter(e => e.hostState === 'restarting')
    const starting = activeBackends.filter(e => e.hostState === 'starting')
    const faulted = activeBackends.filter(e => e.hostState === 'faulted')

    if (running.length > 0) {
      return {
        hostState: 'running',
        ...(faulted[0]?.hostError ? { hostError: faulted[0].hostError } : {}),
        crashCount,
      }
    }
    if (restarting.length > 0) {
      return {
        hostState: 'restarting',
        ...(restarting[0]?.hostError ? { hostError: restarting[0].hostError } : {}),
        crashCount,
      }
    }
    if (starting.length > 0) {
      return { hostState: 'starting', crashCount }
    }
    if (faulted.length > 0) {
      return {
        hostState: 'faulted',
        ...(faulted[0]?.hostError ? { hostError: faulted[0].hostError } : {}),
        crashCount,
      }
    }
    return { hostState: 'idle', crashCount }
  }

  snapshot(): PluginRuntimeSnapshot {
    const aggregate = this.computeAggregateHostState()
    const plugins: PluginSummary[] = [...this.plugins.values()]
      .sort((a, b) => a.record.installedAt - b.record.installedAt || a.record.id.localeCompare(b.record.id))
      .map(entry => {
        const bundledEntry = this.bundledCatalogById.get(entry.record.id)
        const origin = derivePluginOrigin(entry.record)
        const bundledVersion = bundledEntry?.version ?? entry.record.bundledVersion
        return {
          id: entry.record.id,
          name: entry.manifest?.name ?? entry.record.id,
          version: entry.manifest?.version ?? '0.0.0',
          ...(entry.manifest?.description ? { description: entry.manifest.description } : {}),
          ...(entry.manifest?.author ? { author: entry.manifest.author } : {}),
          ...(entry.manifest?.homepage ? { homepage: entry.manifest.homepage } : {}),
          ...(entry.manifest?.license ? { license: entry.manifest.license } : {}),
          source: entry.record.source,
          origin,
          ...(bundledVersion ? { bundledVersion } : {}),
          ...(bundledEntry ? { bundledAvailable: true } : {}),
          sourcePath: entry.rootDir,
          enabled: entry.record.enabled,
          status: this.safeMode ? 'disabled' : entry.status,
          generation: entry.generation,
          hasBackend: Boolean(entry.manifest?.backend),
          hasFrontend: Boolean(entry.manifest?.frontend),
          ...(entry.manifest?.frontend ? { frontendEntry: entry.manifest.frontend } : {}),
          styles: entry.manifest?.styles ? [...entry.manifest.styles] : [],
          ...(entry.manifest?.platforms ? { platforms: entry.manifest.platforms } : {}),
          ...(entry.manifest?.hostCapabilities ? { hostCapabilities: entry.manifest.hostCapabilities } : {}),
          hostState: this.safeMode ? 'idle' : entry.hostState,
          crashCount: entry.crashTimestamps.length,
          ...(entry.lastError ? { lastError: entry.lastError } : {}),
          installedAt: entry.record.installedAt,
          updatedAt: entry.record.updatedAt,
        }
      })
    const bundledPlugins: BundledPluginSummary[] = this.bundledCatalog.map(item => ({
      id: item.id,
      name: item.name,
      version: item.version,
      dismissed: Object.hasOwn(this.dismissedBundled, item.id),
    }))
    return {
      safeMode: this.safeMode,
      ...(this.safeModeReason ? { safeModeReason: this.safeModeReason } : {}),
      hostState: aggregate.hostState,
      ...(aggregate.hostError ? { hostError: aggregate.hostError } : {}),
      crashCount: aggregate.crashCount,
      plugins,
      platforms: this.platformHost.getPlatformCatalog(),
      builtinPlatformsEnabled: this.platformHost.builtinPlatformsEnabled,
      ...(bundledPlugins.length > 0 ? { bundledPlugins } : {}),
      ...(this.registryWasQuarantined ? { registryRecovered: true } : {}),
    }
  }

  getLogs(pluginId?: string): PluginLogEntry[] {
    if (pluginId) return [...(this.logs.get(pluginId) ?? [])]
    const all: PluginLogEntry[] = []
    for (const entries of this.logs.values()) all.push(...entries)
    return all.sort((a, b) => a.timestamp - b.timestamp).slice(-MAX_LOGS_PER_PLUGIN)
  }

  /** Read-only diagnostic list of currently live plugin worker IDs (for verifying lazy boot). */
  getActiveWorkerIds(): string[] {
    const active: string[] = []
    for (const [id, instance] of this.workers.entries()) {
      if (!instance.exited) active.push(id)
    }
    return active.sort()
  }

  /**
   * Broadcasts a host event to every active plugin worker (including workers currently
   * mid-`activate()` in `starting` / `restarting` state so snapshot transitions emitted
   * after initial state reads are never dropped before `hostState` flips to `running`).
   */
  emitHostEvent(topic: string, data: unknown): void {
    if (this.disposed) return
    for (const instance of this.workers.values()) {
      if (instance.exited || instance.intentionalStop || instance.activationFailed) continue
      const entry = this.plugins.get(instance.pluginId)
      if (
        !entry
        || (entry.hostState !== 'running' && entry.hostState !== 'starting' && entry.hostState !== 'restarting')
      ) {
        continue
      }
      try {
        instance.child.postMessage({ type: 'host-event', topic, data })
      } catch {
        // Ignore post errors if worker is already exiting.
      }
    }
  }

  async loadDevDirectory(dirPath: string): Promise<PluginSummary> {
    this.ensureAlive()
    const resolvedDir = path.resolve(dirPath)
    if (!fs.existsSync(resolvedDir) || !fs.statSync(resolvedDir).isDirectory()) {
      throw new PluginManagerError('invalid-manifest', '请选择有效的本地插件目录')
    }
    const manifestPath = resolveInsidePluginRoot(resolvedDir, 'plugin.json')
    if (!manifestPath || !fs.existsSync(manifestPath)) {
      throw new PluginManagerError('invalid-manifest', '所选目录根目录缺少 plugin.json')
    }
    const manifest = parsePluginManifest(JSON.parse(fs.readFileSync(manifestPath, 'utf8')))
    const existing = this.plugins.get(manifest.id)
    if (existing && this.options.douyuBridge?.hasActiveWrites()) {
      throw new PluginManagerError('plugin-write-busy', '当前有正在进行的写入操作，请等待完成后再重载或替换插件')
    }

    const willEnable = existing ? existing.record.enabled : true
    if (willEnable && !this.safeMode) {
      this.assertPlatformNoConflict(manifest.id, manifest.platforms)
    }

    const now = this.now()
    const record: InstalledPluginRecord = {
      id: manifest.id,
      source: 'dev',
      origin: 'dev',
      path: resolvedDir,
      enabled: willEnable,
      installedAt: existing?.record.installedAt ?? now,
      updatedAt: now,
    }
    const nextGen = (existing?.generation ?? 0) + 1
    const inspected = this.inspectPluginEntry(record, resolvedDir, nextGen, existing)
    if (inspected.status === 'error') {
      throw new PluginManagerError('invalid-manifest', inspected.lastError ?? '插件目录校验失败')
    }

    await this.enqueuePluginLifecycle(record.id, async () => {
      if (this.plugins.has(record.id) && this.options.douyuBridge?.hasActiveWrites()) {
        throw new PluginManagerError('plugin-write-busy', '当前有正在进行的写入操作，请等待完成后再重载或替换插件')
      }
      const ownershipSnapshot = this.platformHost.snapshotPluginOwnership(record.id)
      let reservedGeneration: number | undefined
      let deferredEvents: PlatformOwnerChangeEvent[] = []
      if (record.enabled && !this.safeMode) {
        const reserved = this.reservePlatformsAtomically(record.id, manifest.platforms, {
          emit: false,
          terminatePrevious: false,
        })
        reservedGeneration = reserved.generation
        deferredEvents = reserved.events
      }
      inspected.crashTimestamps = []
      inspected.hostError = undefined
      const prevEntry = this.plugins.get(record.id)
      const prevPending = this.pendingVerifyingBundled.get(record.id)
      const prevOverride = Object.hasOwn(this.bundledEnabledOverrides, record.id)
        ? this.bundledEnabledOverrides[record.id]
        : undefined
      this.pendingVerifyingBundled.delete(record.id)
      delete this.bundledEnabledOverrides[record.id]
      this.plugins.set(record.id, inspected)
      try {
        this.saveRegistry()
      } catch (error) {
        if (prevEntry) this.plugins.set(record.id, prevEntry)
        else this.plugins.delete(record.id)
        if (prevPending) this.pendingVerifyingBundled.set(record.id, prevPending)
        if (prevOverride !== undefined) this.bundledEnabledOverrides[record.id] = prevOverride
        this.platformHost.restorePluginOwnership(record.id, ownershipSnapshot, { emit: false })
        throw error
      }
      if (prevPending) {
        try {
          this.trackedStagedDirs.delete(prevPending.stagedDir)
          if (this.pendingVerifyingBundled.size === 0 && this.trackedStagedDirs.size === 0) {
            this.clearPendingStagingFile()
          } else if (this.options.coreBootContext?.phase === 'verifying' && !this.coreBootCommitted) {
            this.savePendingStagingFile()
          }
        } catch (stagingError) {
          const msg = stagingError instanceof Error ? stagingError.message : String(stagingError)
          this.appendLog('host', 'warn', `更新预装暂存清单失败（不影响已提交的插件状态）: ${msg}`)
        }
      }
      this.platformHost.finalizeReplacedOwnership(record.id, ownershipSnapshot)
      if (!this.safeMode && record.enabled && manifest.backend) {
        this.platformHost.emitOwnerChanges(deferredEvents)
        await this.ensurePluginWorkerRunning(inspected, true, reservedGeneration)
      } else {
        inspected.hostState = 'idle'
        if (!record.enabled) {
          this.platformHost.releasePlugin(record.id)
        } else if (!this.safeMode) {
          if (reservedGeneration !== undefined && manifest.platforms?.length) {
            this.emitReleasedOnly(deferredEvents)
            this.platformHost.completePluginActivation(record.id, reservedGeneration, false, '插件声明了平台但缺少后端入口')
          } else {
            this.platformHost.emitOwnerChanges(deferredEvents)
          }
        }
        await this.stopPluginWorker(record.id, true)
        this.publishState()
      }
      // Prune old installed directories ONLY after any old worker has exited (prevents Windows file-lock errors).
      if (prevEntry && prevEntry.record.source === 'installed') {
        this.pruneUnreferencedInstallDir(prevEntry.record.path)
      }
      if (prevPending?.previousDiskRecord?.source === 'installed') {
        this.pruneUnreferencedInstallDir(prevPending.previousDiskRecord.path)
      }
    })
    return this.requireSummary(record.id)
  }

  private emitReleasedOnly(events: readonly PlatformOwnerChangeEvent[]): void {
    const released = events.filter(event => event.reason === 'released')
    if (released.length > 0) {
      this.platformHost.emitOwnerChanges(released)
    }
  }

  private assertPlatformNoConflict(pluginId: string, platforms?: PluginManifest['platforms']): void {
    try {
      this.platformHost.assertNoManifestConflict(pluginId, platforms)
    } catch (error) {
      if (error instanceof PlatformConflictError) {
        throw new PluginManagerError('platform-conflict', error.message)
      }
      throw error
    }
  }

  /**
   * Synchronously check & atomically reserve all declared platforms as `'activating'` BEFORE
   * mutating registry or persisting `enabled: true` to disk.
   */
  private reservePlatformsAtomically(
    pluginId: string,
    platforms?: PluginManifest['platforms'],
    options?: PlatformReservationOptions,
  ): { readonly generation: number; readonly events: PlatformOwnerChangeEvent[] } {
    this.assertPlatformNoConflict(pluginId, platforms)
    const generation = ++this.workerGeneration
    try {
      const events = this.platformHost.beginPluginActivation(pluginId, generation, platforms, options)
      return { generation, events }
    } catch (error) {
      if (error instanceof PlatformConflictError) {
        throw new PluginManagerError('platform-conflict', error.message)
      }
      throw error
    }
  }

  /**
   * Synchronously check & atomically reserve all declared platforms as `'dormant'` (generation 0)
   * WITHOUT spawning a worker.
   */
  private reserveDormantPlatformsAtomically(
    pluginId: string,
    platforms?: PluginManifest['platforms'],
    options?: PlatformReservationOptions,
  ): PlatformOwnerChangeEvent[] {
    this.assertPlatformNoConflict(pluginId, platforms)
    try {
      return this.platformHost.reserveDormantPlatforms(pluginId, platforms, options)
    } catch (error) {
      if (error instanceof PlatformConflictError) {
        throw new PluginManagerError('platform-conflict', error.message)
      }
      throw error
    }
  }

  private assertExpectedInstallTarget(expectedTarget?: PluginInstallTargetExpectation): void {
    if (!expectedTarget) return
    const current = this.plugins.get(expectedTarget.pluginId)
    if (expectedTarget.existing === null) {
      if (current) {
        throw new PluginManagerError('stale-plan', '目标插件已在确认前被安装，请关闭后重新打开核对')
      }
      return
    }
    if (!current
      || (current.manifest?.version ?? '0.0.0') !== expectedTarget.existing.version
      || current.record.source !== expectedTarget.existing.source
      || current.record.updatedAt !== expectedTarget.existing.updatedAt
      || current.record.enabled !== expectedTarget.existing.enabled) {
      throw new PluginManagerError('stale-plan', '当前已安装插件状态在确认前已发生变化，请关闭后重新打开核对')
    }
  }

  inspectPackageFile(filePath: string): {
    preview: PluginPackagePreview
    sha256?: string
    expectedTarget?: PluginInstallTargetExpectation
  } {
    this.ensureAlive()
    const requestId = randomUUID()
    const resolved = path.resolve(filePath)
    const fileName = path.basename(resolved)
    let fileSize = 0
    try {
      const read = readBoundedPackageFile(resolved)
      fileSize = read.fileSize
      const manifest = inspectPluginZipManifest(read.archive)
      const sha256 = createHash('sha256').update(read.archive).digest('hex')
      const existing = this.plugins.get(manifest.id)
      const expectedTarget: PluginInstallTargetExpectation = {
        pluginId: manifest.id,
        existing: existing ? {
          version: existing.manifest?.version ?? '0.0.0',
          source: existing.record.source,
          updatedAt: existing.record.updatedAt,
          enabled: existing.record.enabled,
        } : null,
      }
      return {
        sha256,
        expectedTarget,
        preview: {
          requestId,
          filePath: resolved,
          fileName,
          fileSize: read.archive.length,
          valid: true,
          manifest: {
            id: manifest.id,
            name: manifest.name,
            version: manifest.version,
            ...(manifest.description ? { description: manifest.description } : {}),
            ...(manifest.author ? { author: manifest.author } : {}),
            ...(manifest.homepage ? { homepage: manifest.homepage } : {}),
            ...(manifest.license ? { license: manifest.license } : {}),
            hasBackend: Boolean(manifest.backend),
            hasFrontend: Boolean(manifest.frontend),
          },
          ...(existing ? {
            existing: {
              version: existing.manifest?.version ?? '0.0.0',
              source: existing.record.source,
              enabled: existing.record.enabled,
            },
          } : {}),
        },
      }
    } catch (error) {
      return {
        preview: {
          requestId,
          filePath: resolved,
          fileName,
          fileSize,
          valid: false,
          error: error instanceof Error ? error.message : '插件包解析失败',
        },
      }
    }
  }

  async installPackageFromVerifiedFile(
    filePath: string,
    expectedSha256: string,
    expectedTarget?: PluginInstallTargetExpectation,
  ): Promise<PluginSummary> {
    this.ensureAlive()
    const { archive } = readBoundedPackageFile(filePath)
    const actualSha256 = createHash('sha256').update(archive).digest('hex')
    if (actualSha256 !== expectedSha256) {
      throw new PluginManagerError('stale-plan', '插件包内容在确认前已发生变化，请关闭后重新打开核对')
    }
    this.assertExpectedInstallTarget(expectedTarget)
    return this.installPackageBuffer(archive, expectedTarget)
  }

  async installPackageFromFile(filePath: string): Promise<PluginSummary> {
    this.ensureAlive()
    const { archive } = readBoundedPackageFile(filePath)
    return this.installPackageBuffer(archive)
  }

  async installPackageBuffer(
    archive: Buffer,
    expectedTarget?: PluginInstallTargetExpectation,
  ): Promise<PluginSummary> {
    this.ensureAlive()
    if (this.options.douyuBridge?.hasActiveWrites()) {
      throw new PluginManagerError('plugin-write-busy', '当前有正在进行的写入操作，请等待完成后再安装或更新插件')
    }
    const preverifiedManifest = inspectPluginZipManifest(archive)
    if (expectedTarget && expectedTarget.pluginId !== preverifiedManifest.id) {
      throw new PluginManagerError('stale-plan', '插件包内容在确认前已发生变化，请关闭后重新打开核对')
    }
    this.assertExpectedInstallTarget(expectedTarget)
    const sha256 = createHash('sha256').update(archive).digest('hex')
    await this.enqueuePluginLifecycle(preverifiedManifest.id, async () => {
      await this.installVerifiedPackageWithinLifecycle({
        archive,
        sha256,
        expectedTarget,
        origin: 'user',
        defaultEnabled: true,
        startWorker: true,
        deferVerifyingPersist: false,
        clearDismissedOnCommit: true,
        detachPendingVerifying: true,
        allowPlatformConflictDegrade: false,
      })
    })
    return this.requireSummary(preverifiedManifest.id)
  }

  /**
   * Extract a `.fy` archive into a brand-new unique immutable leaf directory (`<id>/<safeVersion>-<sha8>-<nonce8>/`),
   * NEVER moving or deleting any currently-referenced directory beforehand.
   * Persist `registry.json` (or sibling `pending-bundled-staging.json` during verifying) atomically FIRST,
   * and prune unreferenced older directories AFTER commit.
   * Caller MUST hold `enqueuePluginLifecycle(manifest.id)`.
   */
  private async installVerifiedPackageWithinLifecycle(input: {
    readonly archive: Buffer
    readonly sha256: string
    readonly expectedTarget?: PluginInstallTargetExpectation
    readonly origin: 'user' | 'bundled'
    readonly bundledVersion?: string
    readonly defaultEnabled?: boolean
    readonly startWorker: boolean
    readonly deferVerifyingPersist: boolean
    readonly clearDismissedOnCommit: boolean
    readonly detachPendingVerifying: boolean
    readonly allowPlatformConflictDegrade: boolean
  }): Promise<void> {
    this.ensureAlive()
    if (input.origin === 'user' && this.options.douyuBridge?.hasActiveWrites()) {
      throw new PluginManagerError('plugin-write-busy', '当前有正在进行的写入操作，请等待完成后再安装或更新插件')
    }
    fs.mkdirSync(this.stagingRoot, { recursive: true })
    fs.mkdirSync(this.installedRoot, { recursive: true })
    const stageDir = path.join(this.stagingRoot, randomUUID())
    try {
      extractPluginZipToDirectory(input.archive, stageDir)
      const manifestPath = resolveInsidePluginRoot(stageDir, 'plugin.json')
      if (!manifestPath || !isRegularFile(manifestPath)) {
        throw new PluginManifestError('invalid-manifest', '插件包根目录缺少 plugin.json')
      }
      const manifest = parsePluginManifest(JSON.parse(fs.readFileSync(manifestPath, 'utf8')))
      if (input.expectedTarget && input.expectedTarget.pluginId !== manifest.id) {
        throw new PluginManagerError('stale-plan', '插件包内容在确认前已发生变化，请关闭后重新打开核对')
      }
      this.assertExpectedInstallTarget(input.expectedTarget)

      const now = this.now()
      const existing = this.plugins.get(manifest.id)
      const desiredEnabled = existing ? existing.record.enabled : (input.defaultEnabled ?? true)
      const pluginParentDir = path.join(this.installedRoot, manifest.id)
      fs.mkdirSync(pluginParentDir, { recursive: true })
      const { relInstallPath, finalDir } = this.allocateUniqueVersionedInstallDir(manifest.id, manifest.version, input.sha256)

      const previewRecord: InstalledPluginRecord = {
        id: manifest.id,
        source: 'installed',
        origin: input.origin,
        path: relInstallPath,
        enabled: desiredEnabled,
        installedAt: existing?.record.installedAt ?? now,
        updatedAt: now,
        ...(input.origin === 'bundled' && input.bundledVersion ? { bundledVersion: input.bundledVersion } : {}),
        packageSha256: input.sha256,
      }
      const preview = this.inspectPluginEntry(previewRecord, stageDir, (existing?.generation ?? 0) + 1)
      if (preview.status === 'error') {
        throw new PluginManagerError('invalid-manifest', preview.lastError ?? '插件包校验失败')
      }

      let effectiveEnabled = desiredEnabled
      let conflictError: string | undefined
      if (effectiveEnabled && !this.safeMode) {
        try {
          this.assertPlatformNoConflict(manifest.id, manifest.platforms)
        } catch (error) {
          if (input.allowPlatformConflictDegrade && error instanceof PluginManagerError && error.code === 'platform-conflict') {
            effectiveEnabled = false
            conflictError = error.message
            this.appendLog(manifest.id, 'error', `预装插件平台声明冲突，已停用: ${error.message}`)
          } else {
            throw error
          }
        }
      }

      const prevDismissed = Object.hasOwn(this.dismissedBundled, manifest.id) ? this.dismissedBundled[manifest.id] : undefined
      const prevOverride = Object.hasOwn(this.bundledEnabledOverrides, manifest.id) ? this.bundledEnabledOverrides[manifest.id] : undefined
      const prevPending = this.pendingVerifyingBundled.get(manifest.id)
      const prevTrackedStaged = new Set(this.trackedStagedDirs)

      const commitRecord: InstalledPluginRecord = {
        id: manifest.id,
        source: 'installed',
        origin: input.origin,
        path: relInstallPath,
        enabled: effectiveEnabled,
        installedAt: existing?.record.installedAt ?? now,
        updatedAt: now,
        ...(input.origin === 'bundled' && input.bundledVersion ? { bundledVersion: input.bundledVersion } : {}),
        packageSha256: input.sha256,
      }

      const renameDir = this.options.renameDir ?? fs.renameSync
      const ownershipSnapshot = this.platformHost.snapshotPluginOwnership(manifest.id)
      let placedFinalDir = false
      let reservedGeneration: number | undefined
      let reservedBootZero = false
      let deferredEvents: PlatformOwnerChangeEvent[] = []
      let installedEntry!: ManagedPlugin
      const deferToVerifying = Boolean(
        input.deferVerifyingPersist
        && !this.coreBootCommitted
        && this.options.coreBootContext?.phase === 'verifying',
      )

      // Strictly synchronous commit turn (ZERO awaits between reserve, plugins.set, saveRegistry,
      // finalizeReplacedOwnership, and emitOwnerChanges) so no sibling plugin can interleave or
      // hijack a removed platform during rollback or before release events are observed.
      try {
        // NEVER move or remove any currently-referenced install directory; place into a fresh unique leaf!
        renameDir(stageDir, finalDir)
        placedFinalDir = true

        installedEntry = this.inspectPluginEntry(commitRecord, finalDir, (existing?.generation ?? 0) + 1, existing)
        if (conflictError) {
          installedEntry.status = 'error'
          installedEntry.lastError = conflictError
        }
        installedEntry.crashTimestamps = []
        installedEntry.hostError = undefined

        if (effectiveEnabled && !this.safeMode) {
          if (input.startWorker) {
            const reserved = this.reservePlatformsAtomically(manifest.id, manifest.platforms, {
              emit: false,
              terminatePrevious: false,
            })
            reservedGeneration = reserved.generation
            deferredEvents = reserved.events
          } else if (manifest.platforms?.length || ownershipSnapshot.entries.length > 0) {
            if (!manifest.platforms?.length || (isLazyPlatformPlugin(manifest) && installedEntry.status !== 'error')) {
              deferredEvents = this.reserveDormantPlatformsAtomically(manifest.id, manifest.platforms, {
                emit: false,
                terminatePrevious: false,
              })
              installedEntry.hostState = 'idle'
            } else {
              deferredEvents = this.platformHost.beginPluginActivation(manifest.id, 0, manifest.platforms, {
                emit: false,
                terminatePrevious: false,
              })
            }
            reservedBootZero = true
          }
        }

        this.plugins.set(commitRecord.id, installedEntry)
        if (input.clearDismissedOnCommit) {
          delete this.dismissedBundled[commitRecord.id]
        }

        if (deferToVerifying) {
          const previousDiskRecord = prevPending
            ? prevPending.previousDiskRecord
            : (existing ? { ...existing.record } : undefined)
          this.pendingVerifyingBundled.set(manifest.id, {
            action: previousDiskRecord ? 'upgraded' : 'installed',
            ...(previousDiskRecord ? { previousDiskRecord } : {}),
            stagedDir: relInstallPath,
            ...(prevPending?.userToggledEnabled !== undefined ? { userToggledEnabled: prevPending.userToggledEnabled } : {}),
          })
          this.trackedStagedDirs.add(relInstallPath)
          // Persist ONLY the sibling staging metadata; keep registry.json pointing intact to Slot A!
          this.savePendingStagingFile()
        } else {
          if (input.detachPendingVerifying) {
            this.pendingVerifyingBundled.delete(manifest.id)
          }
          delete this.bundledEnabledOverrides[commitRecord.id]
          // STRICT IRREVERSIBLE COMMIT POINT: once saveRegistry() succeeds, never roll back memory or delete finalDir!
          this.saveRegistry()
        }
      } catch (error) {
        if (existing) this.plugins.set(manifest.id, existing)
        else this.plugins.delete(manifest.id)
        if (prevDismissed) this.dismissedBundled[manifest.id] = prevDismissed
        else delete this.dismissedBundled[manifest.id]
        if (prevOverride !== undefined) this.bundledEnabledOverrides[manifest.id] = prevOverride
        else delete this.bundledEnabledOverrides[manifest.id]
        if (prevPending) this.pendingVerifyingBundled.set(manifest.id, prevPending)
        else this.pendingVerifyingBundled.delete(manifest.id)
        this.trackedStagedDirs.clear()
        for (const item of prevTrackedStaged) this.trackedStagedDirs.add(item)

        if (placedFinalDir && fs.existsSync(finalDir)) {
          try { fs.rmSync(finalDir, { recursive: true, force: true }) } catch { /* Best-effort rollback cleanup. */ }
        }

        if (reservedGeneration !== undefined || reservedBootZero) {
          this.platformHost.restorePluginOwnership(manifest.id, ownershipSnapshot, { emit: false })
        }
        throw error
      }

      // Post-commit best-effort staging manifest cleanup (never rolls back committed registry.json or deletes finalDir!).
      if (!deferToVerifying && prevPending) {
        try {
          this.trackedStagedDirs.delete(prevPending.stagedDir)
          if (this.pendingVerifyingBundled.size === 0 && this.trackedStagedDirs.size === 0) {
            this.clearPendingStagingFile()
          } else if (this.options.coreBootContext?.phase === 'verifying' && !this.coreBootCommitted) {
            this.savePendingStagingFile()
          }
        } catch (stagingError) {
          const msg = stagingError instanceof Error ? stagingError.message : String(stagingError)
          this.appendLog('host', 'warn', `更新预装暂存清单失败（不影响已提交的插件状态）: ${msg}`)
        }
      }

      // Finalize ownership & emit owner-change events synchronously BEFORE any worker stop/start `await`.
      // Keep `hostState = 'idle'` before emitting so any synchronous `ensurePluginActivated` skips
      // the running fast-path and queues behind this lifecycle turn's `stopPluginWorker`.
      this.platformHost.finalizeReplacedOwnership(commitRecord.id, ownershipSnapshot)
      installedEntry.hostState = 'idle'

      const shouldStartNewWorker = Boolean(
        input.startWorker
        && !this.safeMode
        && installedEntry.record.enabled
        && installedEntry.manifest?.backend
        && installedEntry.status !== 'error',
      )

      if (shouldStartNewWorker) {
        this.platformHost.emitOwnerChanges(deferredEvents)
      } else if (input.startWorker) {
        if (!installedEntry.record.enabled) {
          this.platformHost.releasePlugin(commitRecord.id)
        } else if (!this.safeMode) {
          if (reservedGeneration !== undefined && installedEntry.manifest?.platforms?.length) {
            this.emitReleasedOnly(deferredEvents)
            this.platformHost.completePluginActivation(
              commitRecord.id,
              reservedGeneration,
              false,
              installedEntry.lastError ?? '插件后端入口缺失或不可用',
            )
          } else {
            this.platformHost.emitOwnerChanges(deferredEvents)
          }
        }
      } else {
        if (!installedEntry.record.enabled) {
          this.platformHost.releasePlugin(commitRecord.id)
        } else if (
          !this.safeMode
          && installedEntry.manifest?.platforms?.length
          && (installedEntry.status === 'error' || !installedEntry.manifest.backend)
        ) {
          this.emitReleasedOnly(deferredEvents)
          this.platformHost.completePluginActivation(
            commitRecord.id,
            0,
            false,
            installedEntry.lastError ?? '插件后端入口缺失或不可用',
          )
        } else if (!this.safeMode) {
          this.platformHost.emitOwnerChanges(deferredEvents)
        }
      }

      if (shouldStartNewWorker) {
        await this.ensurePluginWorkerRunning(installedEntry, true, reservedGeneration)
      } else {
        if (this.workers.has(manifest.id)) {
          await this.stopPluginWorker(manifest.id, true)
        }
        if (input.startWorker) {
          this.publishState()
        }
      }

      // Prune unreferenced older install directories ONLY after old worker exit so Windows has no file locks.
      if (!deferToVerifying) {
        if (existing && existing.record.source === 'installed') {
          this.pruneUnreferencedInstallDir(existing.record.path)
        }
        if (prevPending?.previousDiskRecord?.source === 'installed') {
          this.pruneUnreferencedInstallDir(prevPending.previousDiskRecord.path)
        }
      }
    } catch (error) {
      if (error instanceof PluginManagerError || error instanceof PluginManifestError || error instanceof ZipExtractError) {
        throw error
      }
      throw new PluginManagerError('invalid-archive', error instanceof Error ? error.message : '插件包安装失败')
    } finally {
      if (fs.existsSync(stageDir)) {
        try { fs.rmSync(stageDir, { recursive: true, force: true }) } catch { /* Ignore staging cleanup errors. */ }
      }
    }
  }

  async setEnabled(pluginId: string, enabled: boolean): Promise<PluginSummary> {
    this.ensureAlive()
    const entry = this.plugins.get(pluginId)
    if (!entry) throw new PluginManagerError('plugin-not-found', '未找到指定插件')
    const isHealthyEnabled = (target: ManagedPlugin): boolean => (
      target.status === 'enabled' && (
        !target.manifest?.backend
        || target.hostState === 'running'
        || (isLazyPlatformPlugin(target.manifest) && target.hostState === 'idle')
      )
    )
    if (entry.record.enabled === enabled && (!enabled || isHealthyEnabled(entry))) {
      return this.requireSummary(pluginId)
    }
    if (!enabled && this.options.douyuBridge?.hasActiveWrites()) {
      throw new PluginManagerError('plugin-write-busy', '插件当前有正在执行的写入操作，请等待结束后再停用')
    }

    await this.enqueuePluginLifecycle(pluginId, async () => {
      const current = this.plugins.get(pluginId)
      if (!current) throw new PluginManagerError('plugin-not-found', '未找到指定插件')
      // Re-check idempotency INSIDE the serialized per-plugin queue so a duplicate `setEnabled(id, true)`
      // queued while lazy activation was `'starting'` never resets a now-running worker back to `'dormant'`.
      if (current.record.enabled === enabled && (!enabled || isHealthyEnabled(current))) {
        return
      }
      if (!enabled && this.options.douyuBridge?.hasActiveWrites()) {
        throw new PluginManagerError('plugin-write-busy', '插件当前有正在执行的写入操作，请等待结束后再停用')
      }
      const nextRecord: InstalledPluginRecord = {
        ...current.record,
        enabled,
        updatedAt: this.now(),
      }
      const refreshed = this.inspectPluginEntry(nextRecord, current.rootDir, current.generation + 1, current)
      const effectivePlatforms = refreshed.manifest?.platforms ?? (refreshed.status === 'error' ? current.manifest?.platforms : undefined)
      const shouldKeepLazyDormant = enabled
        && !this.safeMode
        && refreshed.status !== 'error'
        && isLazyPlatformPlugin(refreshed.manifest)
      const ownershipSnapshot = this.platformHost.snapshotPluginOwnership(pluginId)
      let reservedGeneration: number | undefined
      let deferredEvents: PlatformOwnerChangeEvent[] = []
      if (enabled && !this.safeMode) {
        if (shouldKeepLazyDormant) {
          deferredEvents = this.reserveDormantPlatformsAtomically(pluginId, effectivePlatforms, {
            emit: false,
            terminatePrevious: false,
          })
        } else {
          const reserved = this.reservePlatformsAtomically(pluginId, effectivePlatforms, {
            emit: false,
            terminatePrevious: false,
          })
          reservedGeneration = reserved.generation
          deferredEvents = reserved.events
        }
      }
      refreshed.crashTimestamps = []
      refreshed.hostError = undefined
      const pending = this.pendingVerifyingBundled.get(pluginId)
      const prevUserToggle = pending?.userToggledEnabled
      const prevOverride = Object.hasOwn(this.bundledEnabledOverrides, pluginId)
        ? this.bundledEnabledOverrides[pluginId]
        : undefined
      if (pending) {
        pending.userToggledEnabled = enabled
        if (!pending.previousDiskRecord) {
          // Brand-new verifying bundled plugin: persist toggle via additive bundledEnabledOverrides
          // without exposing any uncommitted staged path in registry.json's plugins array!
          this.bundledEnabledOverrides[pluginId] = enabled
        }
      }
      this.plugins.set(pluginId, refreshed)
      try {
        this.saveRegistry()
      } catch (error) {
        this.plugins.set(pluginId, current)
        if (pending) pending.userToggledEnabled = prevUserToggle
        if (prevOverride !== undefined) this.bundledEnabledOverrides[pluginId] = prevOverride
        else delete this.bundledEnabledOverrides[pluginId]
        if (enabled && !this.safeMode) {
          this.platformHost.restorePluginOwnership(pluginId, ownershipSnapshot, { emit: false })
        }
        throw error
      }

      if (this.safeMode) {
        this.publishState()
        return
      }
      if (!enabled) {
        refreshed.hostState = 'idle'
        this.platformHost.releasePlugin(pluginId)
        await this.stopPluginWorker(pluginId, true)
        this.publishState()
      } else if (shouldKeepLazyDormant) {
        this.platformHost.finalizeReplacedOwnership(pluginId, ownershipSnapshot)
        refreshed.hostState = 'idle'
        this.platformHost.emitOwnerChanges(deferredEvents)
        await this.stopPluginWorker(pluginId, true)
        this.publishState()
      } else if (refreshed.manifest?.backend && refreshed.status !== 'error') {
        this.platformHost.finalizeReplacedOwnership(pluginId, ownershipSnapshot)
        this.platformHost.emitOwnerChanges(deferredEvents)
        await this.ensurePluginWorkerRunning(refreshed, true, reservedGeneration)
      } else {
        this.platformHost.finalizeReplacedOwnership(pluginId, ownershipSnapshot)
        refreshed.hostState = 'idle'
        if (reservedGeneration !== undefined && effectivePlatforms?.length) {
          this.emitReleasedOnly(deferredEvents)
          this.platformHost.completePluginActivation(
            pluginId,
            reservedGeneration,
            false,
            refreshed.lastError ?? '插件后端入口缺失或不可用',
          )
        } else {
          this.platformHost.emitOwnerChanges(deferredEvents)
        }
        await this.stopPluginWorker(pluginId, true)
        this.publishState()
      }
    })
    return this.requireSummary(pluginId)
  }

  async reloadPlugin(pluginId: string): Promise<PluginSummary> {
    this.ensureAlive()
    const entry = this.plugins.get(pluginId)
    if (!entry) throw new PluginManagerError('plugin-not-found', '未找到指定插件')
    if (this.options.douyuBridge?.hasActiveWrites()) {
      throw new PluginManagerError('plugin-write-busy', '当前有正在进行的写入操作，请等待完成后再热重载')
    }

    await this.enqueuePluginLifecycle(pluginId, async () => {
      const current = this.plugins.get(pluginId)
      if (!current) throw new PluginManagerError('plugin-not-found', '未找到指定插件')
      if (this.options.douyuBridge?.hasActiveWrites()) {
        throw new PluginManagerError('plugin-write-busy', '当前有正在进行的写入操作，请等待完成后再热重载')
      }
      const hadLiveDanmaku = this.platformHost.activeDanmakuSessionCount(pluginId) > 0
      const wasFaultedOrFailed = current.hostState === 'faulted'
        || current.status === 'error'
        || (current.manifest?.platforms ?? []).some(p => this.platformHost.getPlatformState(p.id) === 'failed')

      const nextRecord: InstalledPluginRecord = {
        ...current.record,
        updatedAt: this.now(),
      }
      const refreshed = this.inspectPluginEntry(nextRecord, current.rootDir, current.generation + 1, current)
      const effectivePlatforms = refreshed.manifest?.platforms ?? (refreshed.status === 'error' ? current.manifest?.platforms : undefined)
      const isLazyReload = isLazyPlatformPlugin(refreshed.manifest)
      const shouldStartEagerly = !this.safeMode
        && refreshed.record.enabled
        && Boolean(refreshed.manifest?.backend)
        && refreshed.status !== 'error'
        && (!isLazyReload || hadLiveDanmaku || wasFaultedOrFailed)
      const shouldReturnDormant = !this.safeMode
        && refreshed.record.enabled
        && refreshed.status !== 'error'
        && isLazyReload
        && !shouldStartEagerly

      const ownershipSnapshot = this.platformHost.snapshotPluginOwnership(pluginId)
      let reservedGeneration: number | undefined
      let deferredEvents: PlatformOwnerChangeEvent[] = []
      if (shouldStartEagerly) {
        const reserved = this.reservePlatformsAtomically(pluginId, effectivePlatforms, {
          emit: false,
          terminatePrevious: false,
        })
        reservedGeneration = reserved.generation
        deferredEvents = reserved.events
      } else if (shouldReturnDormant) {
        // Synchronously claim the new dormant platform set BEFORE any registry mutation or await
        // so concurrent cross-plugin reloads cannot both pass conflict checks and corrupt state.
        deferredEvents = this.reserveDormantPlatformsAtomically(pluginId, effectivePlatforms, {
          emit: false,
          terminatePrevious: false,
        })
      } else if (refreshed.record.enabled && !this.safeMode) {
        const reserved = this.reservePlatformsAtomically(pluginId, effectivePlatforms, {
          emit: false,
          terminatePrevious: false,
        })
        reservedGeneration = reserved.generation
        deferredEvents = reserved.events
      }

      refreshed.crashTimestamps = []
      refreshed.hostError = undefined
      this.plugins.set(pluginId, refreshed)
      try {
        this.saveRegistry()
      } catch (error) {
        this.plugins.set(pluginId, current)
        this.platformHost.restorePluginOwnership(pluginId, ownershipSnapshot, { emit: false })
        throw error
      }
      this.appendLog(pluginId, 'info', `开始热重载 (第 ${refreshed.generation} 代)`)

      if (shouldStartEagerly) {
        this.platformHost.finalizeReplacedOwnership(pluginId, ownershipSnapshot)
        this.platformHost.emitOwnerChanges(deferredEvents)
        // Restart ONLY this plugin's isolated worker; sibling plugins remain undisturbed.
        await this.ensurePluginWorkerRunning(refreshed, true, reservedGeneration)
      } else if (shouldReturnDormant) {
        // Idle lazy platform plugin reload: notify owner-change BEFORE stopping the old worker so
        // in-flight Search / Following requests observe generation invalidation (`account-changed`)
        // instead of a raw RPC disconnect, while `hostState = 'idle'` ensures any synchronous
        // re-activation queues cleanly behind `stopPluginWorker` in this lifecycle chain.
        this.platformHost.finalizeReplacedOwnership(pluginId, ownershipSnapshot)
        refreshed.hostState = 'idle'
        this.platformHost.emitOwnerChanges(deferredEvents)
        await this.stopPluginWorker(pluginId, true)
        this.publishState()
      } else {
        this.platformHost.finalizeReplacedOwnership(pluginId, ownershipSnapshot)
        refreshed.hostState = 'idle'
        if (!refreshed.record.enabled) {
          this.platformHost.releasePlugin(pluginId)
        } else if (!this.safeMode) {
          if (reservedGeneration !== undefined && effectivePlatforms?.length) {
            this.emitReleasedOnly(deferredEvents)
            this.platformHost.completePluginActivation(
              pluginId,
              reservedGeneration,
              false,
              refreshed.lastError ?? '插件后端入口缺失或不可用',
            )
          } else {
            this.platformHost.emitOwnerChanges(deferredEvents)
          }
        }
        await this.stopPluginWorker(pluginId, true)
        this.publishState()
      }
    })
    return this.requireSummary(pluginId)
  }

  async uninstallPlugin(pluginId: string, removeData = false): Promise<PluginRuntimeSnapshot> {
    this.ensureAlive()
    const entry = this.plugins.get(pluginId)
    if (!entry) throw new PluginManagerError('plugin-not-found', '未找到指定插件')
    if (this.options.douyuBridge?.hasActiveWrites()) {
      throw new PluginManagerError('plugin-write-busy', '当前有正在进行的写入操作，请等待完成后再卸载')
    }

    await this.enqueuePluginLifecycle(pluginId, async () => {
      const current = this.plugins.get(pluginId)
      if (!current) throw new PluginManagerError('plugin-not-found', '未找到指定插件')
      if (this.options.douyuBridge?.hasActiveWrites()) {
        throw new PluginManagerError('plugin-write-busy', '当前有正在进行的写入操作，请等待完成后再卸载')
      }
      await this.stopPluginWorker(pluginId, true)
      this.platformHost.releasePlugin(pluginId)
      const prevDismissed = Object.hasOwn(this.dismissedBundled, pluginId) ? this.dismissedBundled[pluginId] : undefined
      const prevOverride = Object.hasOwn(this.bundledEnabledOverrides, pluginId)
        ? this.bundledEnabledOverrides[pluginId]
        : undefined
      const prevPending = this.pendingVerifyingBundled.get(pluginId)
      const bundledMeta = this.bundledCatalogById.get(pluginId)
      if (current.record.origin === 'bundled' || bundledMeta) {
        this.dismissedBundled[pluginId] = {
          dismissedAt: this.now(),
          version: current.record.bundledVersion ?? bundledMeta?.version ?? current.manifest?.version ?? '0.0.0',
        }
      }
      delete this.bundledEnabledOverrides[pluginId]
      this.pendingVerifyingBundled.delete(pluginId)
      this.plugins.delete(pluginId)
      try {
        this.saveRegistry()
      } catch (error) {
        this.plugins.set(pluginId, current)
        if (prevDismissed) this.dismissedBundled[pluginId] = prevDismissed
        else delete this.dismissedBundled[pluginId]
        if (prevOverride !== undefined) this.bundledEnabledOverrides[pluginId] = prevOverride
        if (prevPending) this.pendingVerifyingBundled.set(pluginId, prevPending)
        throw error
      }
      if (prevPending) {
        try {
          this.trackedStagedDirs.delete(prevPending.stagedDir)
          if (this.pendingVerifyingBundled.size === 0 && this.trackedStagedDirs.size === 0) {
            this.clearPendingStagingFile()
          } else if (this.options.coreBootContext?.phase === 'verifying' && !this.coreBootCommitted) {
            this.savePendingStagingFile()
          }
        } catch (stagingError) {
          const msg = stagingError instanceof Error ? stagingError.message : String(stagingError)
          this.appendLog('host', 'warn', `更新预装暂存清单失败（不影响已提交的插件状态）: ${msg}`)
        }
      }
      // NEVER delete a developer's source directory on uninstall.
      if (current.record.source === 'installed') {
        this.pruneUnreferencedInstallDir(current.record.path)
      }
      if (prevPending?.previousDiskRecord?.source === 'installed') {
        this.pruneUnreferencedInstallDir(prevPending.previousDiskRecord.path)
      }
      if (removeData) {
        const pluginDataDir = path.join(this.dataRoot, pluginId)
        if (fs.existsSync(pluginDataDir)) {
          try { fs.rmSync(pluginDataDir, { recursive: true, force: true }) } catch { /* Best-effort cleanup. */ }
        }
      }
      this.logs.delete(pluginId)
      this.publishState()
    })
    return this.snapshot()
  }

  async restartHost(): Promise<PluginRuntimeSnapshot> {
    this.ensureAlive()
    if (this.options.douyuBridge?.hasActiveWrites()) {
      throw new PluginManagerError('plugin-write-busy', '当前有正在进行的写入操作，请等待完成后再重启插件宿主')
    }
    const allIds = [...this.plugins.keys()]
    await Promise.all(allIds.map(pluginId =>
      this.enqueuePluginLifecycle(pluginId, async () => {
        const current = this.plugins.get(pluginId)
        if (!current) return
        const hadLiveDanmaku = this.platformHost.activeDanmakuSessionCount(pluginId) > 0
        const wasFaultedOrFailed = current.hostState === 'faulted'
          || (current.manifest?.platforms ?? []).some(p => this.platformHost.getPlatformState(p.id) === 'failed')
        current.crashTimestamps = []
        current.hostError = undefined
        if (this.safeMode || !current.record.enabled || !current.manifest?.backend || current.status === 'error') {
          await this.stopPluginWorker(pluginId, true)
          current.hostState = 'idle'
          return
        }
        if (isLazyPlatformPlugin(current.manifest) && !hadLiveDanmaku && !wasFaultedOrFailed) {
          await this.stopPluginWorker(pluginId, true)
          current.hostState = 'idle'
          this.reserveDormantPlatformsAtomically(pluginId, current.manifest.platforms)
          return
        }
        await this.ensurePluginWorkerRunning(current, true)
      }),
    ))
    this.publishState()
    return this.snapshot()
  }

  /** Invoke an RPC method registered by a running backend plugin. */
  async invokePlugin(pluginId: string, method: string, args: unknown): Promise<PluginCallResult<unknown>> {
    if (this.disposed) return { ok: false, code: 'service-closed', message: '插件宿主已关闭' }
    if (this.safeMode) return { ok: false, code: 'plugin-safe-mode', message: '安全模式下已暂停插件运行' }
    const entry = this.plugins.get(pluginId)
    if (!entry || !entry.record.enabled || !entry.manifest?.backend || entry.status === 'error') {
      return { ok: false, code: 'plugin-disabled', message: '目标插件未启用或没有后端模块' }
    }
    if (entry.hostState === 'faulted') {
      return { ok: false, code: 'plugin-host-unavailable', message: entry.hostError ?? '插件后端宿主已暂停，请在「设置 > 插件」重启宿主' }
    }
    let instance = this.workers.get(pluginId)
    if (!instance || entry.hostState !== 'running') {
      await this.ensurePluginActivated(pluginId)
      instance = this.workers.get(pluginId)
    }
    if (!instance || entry.hostState !== 'running') {
      return { ok: false, code: 'plugin-host-unavailable', message: entry.hostError ?? '插件后端宿主当前不可用' }
    }
    const res = await this.callWorkerInstance(instance, 'invoke', { pluginId, method, args })
    if (!res.ok) {
      try {
        this.options.onDiagnostic?.({ kind: 'rpc-error', pluginId, method, code: res.code, message: res.message })
      } catch { /* Isolate diagnostic hooks. */ }
    }
    return res
  }

  /**
   * Serve enabled plugin frontend assets under `app://app/plugins/<pluginId>/<generation>/<path>`.
   * Returns null when the URL does not belong to `/plugins/`.
   */
  handleAssetRequest(request: Request): Response | null {
    const url = new URL(request.url)
    if (!url.pathname.startsWith('/plugins/')) return null
    if (this.safeMode) return new Response('安全模式下已禁止加载插件资源', { status: 403 })

    const rest = url.pathname.slice('/plugins/'.length)
    const firstSlash = rest.indexOf('/')
    if (firstSlash <= 0) return new Response('Not found', { status: 404 })
    const pluginId = decodeURIComponent(rest.slice(0, firstSlash))
    const afterId = rest.slice(firstSlash + 1)
    const secondSlash = afterId.indexOf('/')
    if (secondSlash <= 0) return new Response('Not found', { status: 404 })
    const genText = afterId.slice(0, secondSlash)
    const relEncoded = afterId.slice(secondSlash + 1)
    const requestedGen = Number(genText)

    const entry = this.plugins.get(pluginId)
    if (!entry || !entry.record.enabled || !entry.manifest || entry.status === 'error') {
      return new Response('Plugin unavailable', { status: 404 })
    }
    if (!Number.isSafeInteger(requestedGen) || requestedGen !== entry.generation) {
      return new Response('Stale plugin generation', { status: 404 })
    }

    let relPath: string
    try {
      relPath = decodeURIComponent(relEncoded)
    } catch {
      return new Response('Bad path', { status: 400 })
    }
    const fullPath = resolveInsidePluginRoot(entry.rootDir, relPath)
    if (!fullPath || !fs.existsSync(fullPath)) {
      return new Response('Not found', { status: 404 })
    }
    try {
      const stat = fs.lstatSync(fullPath)
      if (!stat.isFile() || stat.isSymbolicLink()) {
        return new Response('Forbidden', { status: 403 })
      }
      const bytes = fs.readFileSync(fullPath)
      return new Response(bytes, {
        status: 200,
        headers: {
          'Content-Type': mimeTypeForPluginAsset(fullPath),
          'Cache-Control': 'no-store',
        },
      })
    } catch {
      return new Response('Read error', { status: 500 })
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    for (const entry of this.plugins.values()) {
      if (entry.restartTimer) {
        clearTimeout(entry.restartTimer)
        entry.restartTimer = null
      }
    }
    const ids = [...this.workers.keys()]
    await Promise.all(ids.map(id => this.stopPluginWorker(id, true)))
    if (!this.staticCatalogPrepared) {
      this.platformHost.markCatalogFailed('插件服务已关闭')
    }
    this.platformHost.dispose()
    this.options.networkBridge?.dispose()
    this.options.socketBridge?.dispose()
    this.options.authBridge?.dispose()
    this.options.toolsBridge?.dispose()
    this.options.douyuBridge?.dispose()
  }

  private enqueuePluginLifecycle<T>(pluginId: string, work: () => Promise<T>): Promise<T> {
    const prev = this.pluginLifecycleChains.get(pluginId) ?? Promise.resolve()
    const run = prev.then(work, work)
    const tail = run.then(() => undefined, () => undefined)
    this.pluginLifecycleChains.set(pluginId, tail)
    void tail.finally(() => {
      if (this.pluginLifecycleChains.get(pluginId) === tail) {
        this.pluginLifecycleChains.delete(pluginId)
      }
    })
    return run
  }

  private enabledBackendPlugins(): ManagedPlugin[] {
    return [...this.plugins.values()].filter(
      entry => entry.record.enabled && entry.manifest?.backend && entry.status !== 'error',
    )
  }

  private async ensurePluginWorkerRunning(entry: ManagedPlugin, forceRestart: boolean, preReservedGeneration?: number): Promise<void> {
    if (this.disposed || this.safeMode || !entry.record.enabled || !entry.manifest?.backend || entry.status === 'error') return
    const pluginId = entry.record.id
    if (entry.restartTimer) {
      clearTimeout(entry.restartTimer)
      entry.restartTimer = null
    }
    const existing = this.workers.get(pluginId)
    if (existing && !forceRestart && entry.hostState === 'running') {
      return
    }
    if (existing) {
      entry.hostState = 'restarting'
      this.publishState()
      await this.stopPluginWorker(pluginId, true)
    }
    if (this.disposed || this.safeMode || this.plugins.get(pluginId) !== entry || !entry.record.enabled) return
    await this.spawnAndLoadPluginWorker(entry, preReservedGeneration)
    this.publishState()
  }

  private async spawnAndLoadPluginWorker(entry: ManagedPlugin, preReservedGeneration?: number): Promise<void> {
    const pluginId = entry.record.id
    entry.hostState = 'starting'
    entry.hostError = undefined
    const generation = preReservedGeneration ?? ++this.workerGeneration
    const ownerKey = `${pluginId}:${generation}`

    // Always bind manifest platforms to this generation BEFORE forking so cold-start requests wait on `whenPlatformReady`.
    try {
      this.platformHost.beginPluginActivation(pluginId, generation, entry.manifest?.platforms)
    } catch (error) {
      entry.status = 'error'
      entry.hostState = 'faulted'
      entry.lastError = error instanceof Error ? error.message : '平台冲突'
      entry.hostError = entry.lastError
      this.appendLog(pluginId, 'error', `平台声明冲突: ${entry.lastError}`)
      return
    }
    this.publishState()

    let child: PluginWorkerProcessLike
    try {
      if (this.options.forkWorker) {
        child = this.options.forkWorker(this.options.workerEntryPath, pluginId)
      } else {
        const electron = await import('electron')
        child = electron.utilityProcess.fork(this.options.workerEntryPath, [], {
          serviceName: `fy1sync-plugin-${pluginId}`,
          stdio: 'pipe',
        }) as unknown as PluginWorkerProcessLike
      }
    } catch (error) {
      entry.hostState = 'faulted'
      entry.hostError = error instanceof Error ? error.message : '无法启动插件后端子进程'
      entry.lastError = entry.hostError
      this.appendLog(pluginId, 'error', entry.hostError)
      this.platformHost.completePluginActivation(pluginId, generation, false, entry.hostError)
      return
    }

    let stderrTail = ''
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderrTail = (stderrTail + String(chunk)).slice(-2048)
    })

    let resolveExit!: () => void
    const exitPromise = new Promise<void>(resolve => { resolveExit = resolve })

    const instance: PluginWorkerInstance = {
      pluginId,
      generation,
      ownerKey,
      child,
      exitPromise,
      intentionalStop: false,
      activationSettled: false,
      activationFailed: false,
      exited: false,
      pendingCalls: new Map(),
      pendingPlatformCalls: new Map(),
    }
    this.workers.set(pluginId, instance)

    let resolveReady!: () => void
    let rejectReady!: (err: Error) => void
    const readyPromise = new Promise<void>((resolve, reject) => {
      resolveReady = resolve
      rejectReady = reject
    })
    let readySettled = false
    const readyTimer = setTimeout(() => {
      if (!readySettled) {
        readySettled = true
        rejectReady(new Error('插件后端子进程启动超时'))
      }
    }, WORKER_READY_TIMEOUT_MS)

    child.on('message', (raw) => {
      // Strictly ignore any messages from superseded worker generations!
      if (this.workers.get(pluginId) !== instance) return
      const msg = raw as Record<string, unknown> | null
      if (!msg || typeof msg !== 'object') return

      if (msg.type === 'ready') {
        if (!readySettled) {
          readySettled = true
          clearTimeout(readyTimer)
          resolveReady()
        }
        return
      }
      if (msg.type === 'reply' && typeof msg.requestId === 'string') {
        const pending = instance.pendingCalls.get(msg.requestId)
        if (!pending) return
        instance.pendingCalls.delete(msg.requestId)
        clearTimeout(pending.timer)
        pending.cleanup?.()
        if (msg.ok) {
          pending.resolve({ ok: true, value: msg.value })
        } else {
          pending.resolve({
            ok: false,
            code: typeof msg.code === 'string' ? msg.code : 'plugin-error',
            message: typeof msg.message === 'string' ? msg.message : '插件调用失败',
            ...(msg.detail !== undefined ? { detail: msg.detail } : {}),
          })
        }
        return
      }
      if (msg.type === 'platform-reply' && typeof msg.requestId === 'string') {
        const pending = instance.pendingPlatformCalls.get(msg.requestId)
        if (!pending) return
        instance.pendingPlatformCalls.delete(msg.requestId)
        clearTimeout(pending.timer)
        pending.cleanup?.()
        if (msg.ok) {
          pending.resolve({ ok: true, value: msg.value })
        } else {
          pending.resolve({
            ok: false,
            code: typeof msg.code === 'string' ? msg.code : 'plugin-error',
            message: typeof msg.message === 'string' ? msg.message : '平台插件调用失败',
            ...(msg.detail !== undefined ? { detail: msg.detail } : {}),
          })
        }
        return
      }
      if (msg.type === 'platform-register' && msg.descriptor && typeof msg.descriptor === 'object') {
        if (instance.activationFailed) {
          this.appendLog(pluginId, 'warn', '忽略已失败插件代次的延迟平台注册')
          return
        }
        const res = this.platformHost.registerPlatformDescriptor(
          pluginId,
          generation,
          msg.descriptor as PluginPlatformDescriptor,
          instance.activationSettled,
        )
        if (!res.ok) {
          instance.activationConflictError = res.message
          this.appendLog(pluginId, 'error', `平台注册被拒绝: ${res.message}`)
        }
        return
      }
      if (msg.type === 'platform-unregister' && typeof msg.platformId === 'string') {
        this.platformHost.unregisterPlatformDescriptor(pluginId, generation, msg.platformId)
        return
      }
      if (
        msg.type === 'platform-danmaku-event'
        && typeof msg.sessionId === 'string'
        && typeof msg.kind === 'string'
      ) {
        this.platformHost.handleWorkerDanmakuEvent(
          pluginId,
          generation,
          msg.sessionId,
          msg.kind as 'message' | 'messageMeta' | 'observedMessage' | 'signal' | 'state' | 'extra',
          msg.payload,
          msg.meta,
        )
        return
      }
      if (msg.type === 'host-stream-open' && typeof msg.requestId === 'string' && msg.input && typeof msg.input === 'object') {
        const parentCallId = typeof msg.parentCallId === 'string' ? msg.parentCallId : undefined
        void this.handleHostStreamOpen(instance, msg.requestId, msg.input as PluginNetStreamRequest, parentCallId)
        return
      }
      if (msg.type === 'host-stream-open-abort' && typeof msg.requestId === 'string') {
        this.options.networkBridge?.abortStreamOpen(instance.ownerKey, msg.requestId)
        return
      }
      if (msg.type === 'host-stream-pull' && typeof msg.requestId === 'string' && typeof msg.streamId === 'string') {
        void this.handleHostStreamPull(instance, msg.requestId, msg.streamId)
        return
      }
      if (msg.type === 'host-stream-close' && typeof msg.streamId === 'string') {
        void this.options.networkBridge?.closeStream(instance.ownerKey, msg.streamId)
        return
      }
      if (msg.type === 'host-ws-open' && typeof msg.requestId === 'string' && msg.input && typeof msg.input === 'object') {
        void this.handleHostWsOpen(instance, msg.requestId, msg.input as PluginNetSocketRequest)
        return
      }
      if (msg.type === 'host-ws-send' && typeof msg.socketId === 'string') {
        const data = msg.data instanceof Uint8Array || typeof msg.data === 'string'
          ? msg.data
          : (ArrayBuffer.isView(msg.data) ? new Uint8Array(msg.data.buffer, msg.data.byteOffset, msg.data.byteLength) : String(msg.data ?? ''))
        this.options.socketBridge?.send(instance.ownerKey, msg.socketId, data)
        return
      }
      if (msg.type === 'host-ws-close' && typeof msg.socketId === 'string') {
        this.options.socketBridge?.close(
          instance.ownerKey,
          msg.socketId,
          typeof msg.code === 'number' ? msg.code : undefined,
          typeof msg.reason === 'string' ? msg.reason : undefined,
        )
        return
      }
      if (msg.type === 'plugin-event' && typeof msg.topic === 'string') {
        this.options.onPluginEvent?.({ pluginId, topic: msg.topic, data: msg.data })
        return
      }
      if (msg.type === 'log' && typeof msg.message === 'string') {
        const level: PluginLogLevel = msg.level === 'error' || msg.level === 'warn' ? msg.level : 'info'
        const targetId = typeof msg.pluginId === 'string' && msg.pluginId ? msg.pluginId : pluginId
        this.appendLog(targetId, level, msg.message, msg.detail)
        return
      }
      if (msg.type === 'host-call' && typeof msg.requestId === 'string' && typeof msg.method === 'string') {
        const parentCallId = typeof msg.parentCallId === 'string' ? msg.parentCallId : undefined
        void this.handleWorkerHostCall(instance, msg.requestId, msg.method, msg.args, parentCallId)
      }
    })

    child.once('exit', (code) => {
      instance.exited = true
      clearTimeout(readyTimer)
      if (!readySettled) {
        readySettled = true
        rejectReady(new Error(`插件后端子进程在就绪前退出 (code=${code})`))
      }

      const isCurrent = this.workers.get(pluginId) === instance
      if (isCurrent) {
        this.workers.delete(pluginId)
      }

      // Always clean up resources bound to THIS exact (pluginId, generation) only!
      this.options.douyuBridge?.onWorkerGenerationExit(generation)
      this.options.networkBridge?.onWorkerExit(ownerKey)
      this.options.socketBridge?.onWorkerExit(ownerKey)
      this.options.toolsBridge?.onWorkerExit(pluginId, generation)
      this.rejectPendingOnInstance(instance, '插件后端宿主已重启')
      resolveExit()

      // Stale generation exit MUST NEVER affect the current generation or sibling plugins!
      if (!isCurrent) {
        this.platformHost.onPluginWorkerExit(pluginId, generation, { intentional: true })
        return
      }
      if (instance.intentionalStop || this.disposed) {
        this.platformHost.onPluginWorkerExit(pluginId, generation, { intentional: true })
        return
      }
      this.handleUnexpectedPluginWorkerExit(pluginId, generation, code, stderrTail)
    })

    try {
      await readyPromise
      if (this.workers.get(pluginId) !== instance || this.disposed) return
      await this.loadPluginIntoWorkerInstance(entry, instance)
      if (this.workers.get(pluginId) !== instance || this.disposed || instance.activationFailed || instance.exited) return
      entry.hostState = 'running'
      entry.hostError = undefined
    } catch (error) {
      if (this.workers.get(pluginId) === instance) {
        instance.activationFailed = true
        entry.hostError = error instanceof Error ? error.message : '插件后端启动失败'
        entry.hostState = 'faulted'
        entry.lastError = entry.hostError
        this.appendLog(pluginId, 'error', entry.hostError, stderrTail || undefined)
        this.platformHost.completePluginActivation(pluginId, generation, false, entry.hostError)
        await this.stopPluginWorker(pluginId, true)
      }
    }
  }

  private handleUnexpectedPluginWorkerExit(pluginId: string, generation: number, code: number, stderrTail: string): void {
    const entry = this.plugins.get(pluginId)
    if (!entry || !entry.record.enabled) {
      this.platformHost.onPluginWorkerExit(pluginId, generation, { intentional: true })
      return
    }

    const now = this.now()
    entry.crashTimestamps = entry.crashTimestamps.filter(ts => now - ts <= CRASH_WINDOW_MS)
    entry.crashTimestamps.push(now)
    this.appendLog(pluginId, 'error', `插件后端子进程意外退出 (code=${code})`, stderrTail || undefined)

    if (entry.crashTimestamps.length >= MAX_CRASHES_IN_WINDOW) {
      entry.hostState = 'faulted'
      entry.hostError = `插件 ${entry.manifest?.name ?? pluginId} 在 60 秒内连续崩溃 ${entry.crashTimestamps.length} 次，已自动暂停。请禁用异常插件后点击「重启插件宿主」。`
      entry.lastError = entry.hostError
      this.platformHost.onPluginWorkerExit(pluginId, generation, { faulted: true, reason: entry.hostError })
      this.publishState()
      return
    }

    entry.hostState = 'restarting'
    entry.hostError = `插件后端异常退出，正在自动恢复 (第 ${entry.crashTimestamps.length} 次)…`
    this.platformHost.onPluginWorkerExit(pluginId, generation, { restarting: true, reason: entry.hostError })
    this.publishState()

    const backoffMs = Math.min(4_000, 400 * (2 ** (entry.crashTimestamps.length - 1)))
    if (entry.restartTimer) clearTimeout(entry.restartTimer)
    entry.restartTimer = setTimeout(() => {
      entry.restartTimer = null
      if (this.disposed || this.safeMode) return
      void this.enqueuePluginLifecycle(pluginId, async () => {
        const latest = this.plugins.get(pluginId)
        if (!latest || !latest.record.enabled || !latest.manifest?.backend || latest.hostState === 'faulted') return
        await this.ensurePluginWorkerRunning(latest, true)
      })
    }, backoffMs)
  }

  private async stopPluginWorker(pluginId: string, intentional: boolean, forceKill = false): Promise<void> {
    const entry = this.plugins.get(pluginId)
    if (entry?.restartTimer) {
      clearTimeout(entry.restartTimer)
      entry.restartTimer = null
    }
    const instance = this.workers.get(pluginId)
    if (!instance) return

    instance.intentionalStop = intentional
    this.platformHost.markGenerationTerminated(pluginId, instance.generation)
    if (!instance.exited) {
      if (!forceKill) {
        await Promise.race([
          this.callWorkerInstance(instance, 'shutdown', {}, 1_500),
          new Promise<void>(resolve => setTimeout(resolve, 1_500)),
        ])
      }
      if (this.workers.get(pluginId) === instance && !instance.exited) {
        try { instance.child.kill() } catch { /* Already exited. */ }
      }
      await Promise.race([
        instance.exitPromise,
        new Promise<void>(resolve => setTimeout(resolve, WORKER_STOP_TIMEOUT_MS)),
      ])
    }
    if (this.workers.get(pluginId) === instance) {
      this.workers.delete(pluginId)
    }
    this.rejectPendingOnInstance(instance, '插件后端已停止')
  }

  private async loadPluginIntoWorkerInstance(entry: ManagedPlugin, instance: PluginWorkerInstance): Promise<void> {
    const pluginId = entry.record.id
    if (!entry.manifest?.backend) return
    const entryAbs = resolveInsidePluginRoot(entry.rootDir, entry.manifest.backend)
    if (!entryAbs) {
      instance.activationFailed = true
      entry.status = 'error'
      entry.hostState = 'faulted'
      entry.lastError = '后端入口路径无效'
      entry.hostError = entry.lastError
      this.platformHost.completePluginActivation(pluginId, instance.generation, false, entry.lastError)
      return
    }

    const dataDir = path.join(this.dataRoot, pluginId)
    const result = await this.callWorkerInstance(
      instance,
      'load',
      {
        pluginId,
        entryPath: entryAbs,
        dataDir,
        manifest: entry.manifest,
      },
      this.options.workerLoadTimeoutMs ?? WORKER_INVOKE_TIMEOUT_MS,
    )
    instance.activationSettled = true

    if (result.ok && !instance.activationConflictError) {
      entry.status = 'enabled'
      entry.lastError = undefined
      this.platformHost.completePluginActivation(pluginId, instance.generation, true)
    } else {
      instance.activationFailed = true
      const errorMessage = instance.activationConflictError ?? (result.ok ? '平台激活失败' : result.message)
      entry.status = 'error'
      entry.lastError = errorMessage
      entry.hostState = 'faulted'
      entry.hostError = errorMessage
      this.appendLog(pluginId, 'error', `后端加载失败: ${errorMessage}`)
      this.platformHost.completePluginActivation(pluginId, instance.generation, false, errorMessage)
      // Immediately terminate the failed/timed-out worker generation so late registrations cannot resurrect it.
      if (this.workers.get(pluginId) === instance) {
        await this.stopPluginWorker(pluginId, true, true)
      }
    }
  }

  private callWorkerInstance(
    instance: PluginWorkerInstance,
    type: 'load' | 'unload' | 'invoke' | 'shutdown',
    payload: Record<string, unknown>,
    timeoutMs = WORKER_INVOKE_TIMEOUT_MS,
  ): Promise<PluginCallResult<unknown>> {
    if (instance.exited) {
      return Promise.resolve({ ok: false, code: 'plugin-host-unavailable', message: '插件后端未运行' })
    }
    const requestId = randomUUID()
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        instance.pendingCalls.delete(requestId)
        resolve({ ok: false, code: 'timeout', message: '插件响应超时' })
      }, timeoutMs)
      instance.pendingCalls.set(requestId, { resolve, timer })
      try {
        instance.child.postMessage({ type, requestId, ...payload })
      } catch (error) {
        instance.pendingCalls.delete(requestId)
        clearTimeout(timer)
        resolve({
          ok: false,
          code: 'ipc-failed',
          message: error instanceof Error ? error.message : '无法向插件宿主发送消息',
        })
      }
    })
  }

  private callPlatformWorker(
    pluginId: string,
    generation: number,
    platformId: string,
    operation: PlatformCallOperation,
    args: unknown,
    signal?: AbortSignal,
    timeoutMs = WORKER_INVOKE_TIMEOUT_MS,
  ): Promise<PluginCallResult<unknown>> {
    if (signal?.aborted) {
      return Promise.resolve({ ok: false, code: 'cancelled', message: '操作已取消' })
    }
    const instance = this.workers.get(pluginId)
    if (!instance || instance.generation !== generation || instance.exited) {
      return Promise.resolve({ ok: false, code: 'plugin-host-unavailable', message: '平台插件进程已重启或未运行' })
    }
    const requestId = randomUUID()
    const netOverride = this.options.networkBridge?.getCurrentContextOverride()
    const toolsOverride = this.options.toolsBridge?.getCurrentContextOverride()
    if (netOverride) {
      this.options.networkBridge!.bindCallContext(instance.ownerKey, requestId, netOverride)
    }
    if (toolsOverride) {
      this.options.toolsBridge!.bindCallContext(instance.ownerKey, requestId, toolsOverride)
    }
    return new Promise((resolve) => {
      const cleanup = () => {
        signal?.removeEventListener('abort', onAbort)
        if (netOverride) this.options.networkBridge?.unbindCallContext(instance.ownerKey, requestId)
        if (toolsOverride) this.options.toolsBridge?.unbindCallContext(instance.ownerKey, requestId)
      }
      const onAbort = () => {
        if (!instance.pendingPlatformCalls.delete(requestId)) return
        clearTimeout(timer)
        cleanup()
        try { instance.child.postMessage({ type: 'platform-cancel', requestId }) } catch { /* Ignore exit race. */ }
        resolve({ ok: false, code: 'cancelled', message: '操作已取消' })
      }
      const timer = setTimeout(() => {
        if (!instance.pendingPlatformCalls.delete(requestId)) return
        cleanup()
        try { instance.child.postMessage({ type: 'platform-cancel', requestId }) } catch { /* Ignore exit race. */ }
        resolve({ ok: false, code: 'timeout', message: '平台插件响应超时' })
      }, timeoutMs)

      signal?.addEventListener('abort', onAbort, { once: true })
      instance.pendingPlatformCalls.set(requestId, { resolve, timer, cleanup })
      try {
        instance.child.postMessage({ type: 'platform-call', requestId, platformId, operation, args })
      } catch (error) {
        instance.pendingPlatformCalls.delete(requestId)
        clearTimeout(timer)
        cleanup()
        resolve({
          ok: false,
          code: 'ipc-failed',
          message: error instanceof Error ? error.message : '无法向平台插件发送调用消息',
        })
      }
    })
  }

  private sendPlatformControl(
    pluginId: string,
    generation: number,
    type: 'platform-danmaku-open' | 'platform-danmaku-close' | 'platform-danmaku-query',
    payload: Record<string, unknown>,
    timeoutMs = 15_000,
  ): Promise<PluginCallResult<unknown>> {
    const instance = this.workers.get(pluginId)
    if (!instance || instance.generation !== generation || instance.exited) {
      return Promise.resolve({ ok: false, code: 'plugin-host-unavailable', message: '平台插件未运行' })
    }
    const requestId = randomUUID()
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        instance.pendingPlatformCalls.delete(requestId)
        resolve({ ok: false, code: 'timeout', message: '平台控制调用超时' })
      }, timeoutMs)
      instance.pendingPlatformCalls.set(requestId, { resolve, timer })
      try {
        instance.child.postMessage({ type, requestId, ...payload })
      } catch (error) {
        instance.pendingPlatformCalls.delete(requestId)
        clearTimeout(timer)
        resolve({
          ok: false,
          code: 'ipc-failed',
          message: error instanceof Error ? error.message : '无法向平台插件发送控制消息',
        })
      }
    })
  }

  private rejectPendingOnInstance(instance: PluginWorkerInstance, message: string): void {
    for (const [id, pending] of [...instance.pendingCalls.entries()]) {
      instance.pendingCalls.delete(id)
      clearTimeout(pending.timer)
      pending.cleanup?.()
      pending.resolve({ ok: false, code: 'host-restarted', message })
    }
    for (const [id, pending] of [...instance.pendingPlatformCalls.entries()]) {
      instance.pendingPlatformCalls.delete(id)
      clearTimeout(pending.timer)
      pending.cleanup?.()
      pending.resolve({ ok: false, code: 'host-restarted', message })
    }
  }

  private postToInstance(instance: PluginWorkerInstance, message: unknown): void {
    if (this.workers.get(instance.pluginId) !== instance || instance.exited) return
    try {
      instance.child.postMessage(message)
    } catch {
      // Worker exited concurrently.
    }
  }

  private async handleHostStreamOpen(
    instance: PluginWorkerInstance,
    requestId: string,
    input: PluginNetStreamRequest,
    parentCallId?: string,
  ): Promise<void> {
    if (!this.options.networkBridge) {
      this.postToInstance(instance, { type: 'host-stream-chunk', requestId, ok: false, code: 'not-available', message: '网络流桥接不可用' })
      return
    }
    try {
      const opened = await this.options.networkBridge.openStream(instance.ownerKey, input, requestId, parentCallId)
      if (this.workers.get(instance.pluginId) !== instance || instance.exited) {
        void this.options.networkBridge.closeStream(instance.ownerKey, opened.streamId)
        return
      }
      this.postToInstance(instance, { type: 'host-stream-chunk', requestId, ok: true, opened })
    } catch (error) {
      const err = error as Error & { code?: string }
      this.postToInstance(instance, {
        type: 'host-stream-chunk',
        requestId,
        ok: false,
        code: typeof err?.code === 'string' ? err.code : 'stream-open-failed',
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }

  private async handleHostStreamPull(
    instance: PluginWorkerInstance,
    requestId: string,
    streamId: string,
  ): Promise<void> {
    if (!this.options.networkBridge) {
      this.postToInstance(instance, { type: 'host-stream-chunk', requestId, ok: false, code: 'not-available', message: '网络流桥接不可用' })
      return
    }
    try {
      const res = await this.options.networkBridge.pullStream(instance.ownerKey, streamId)
      if (res.done) {
        this.postToInstance(instance, { type: 'host-stream-chunk', requestId, ok: true, done: true })
      } else {
        this.postToInstance(instance, { type: 'host-stream-chunk', requestId, ok: true, done: false, chunk: res.chunk })
      }
    } catch (error) {
      this.postToInstance(instance, {
        type: 'host-stream-chunk',
        requestId,
        ok: false,
        code: 'stream-read-failed',
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }

  private async handleHostWsOpen(
    instance: PluginWorkerInstance,
    requestId: string,
    input: PluginNetSocketRequest,
  ): Promise<void> {
    if (!this.options.socketBridge) {
      this.postToInstance(instance, { type: 'host-ws-event', requestId, kind: 'open-error', message: 'WebSocket 桥接不可用' })
      return
    }
    const entry = this.plugins.get(instance.pluginId)
    const allowedSet = new Set<string>(this.platformHost.getSocketHostsForPlugin(instance.pluginId))
    for (const mp of entry?.manifest?.platforms ?? []) {
      for (const h of mp.socketHosts ?? []) allowedSet.add(h)
    }
    try {
      let sentOpened = false
      const { socketId } = await this.options.socketBridge.openSocket(
        instance.ownerKey,
        instance.pluginId,
        instance.generation,
        input,
        [...allowedSet],
        event => this.postToInstance(instance, { type: 'host-ws-event', ...event }),
        createdId => {
          if (this.workers.get(instance.pluginId) !== instance || instance.exited) return
          sentOpened = true
          this.postToInstance(instance, { type: 'host-ws-event', requestId, socketId: createdId, kind: 'opened' })
        },
      )
      if (this.workers.get(instance.pluginId) !== instance || instance.exited) {
        this.options.socketBridge.close(instance.ownerKey, socketId, 1001, 'stale-worker')
        return
      }
      if (!sentOpened) {
        this.postToInstance(instance, { type: 'host-ws-event', requestId, socketId, kind: 'opened' })
      }
    } catch (error) {
      this.postToInstance(instance, {
        type: 'host-ws-event',
        requestId,
        kind: 'open-error',
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }

  private async handleWorkerHostCall(
    instance: PluginWorkerInstance,
    requestId: string,
    method: string,
    rawArgs: unknown,
    parentCallId?: string,
  ): Promise<void> {
    const reply = (payload: Record<string, unknown>) => {
      if (this.workers.get(instance.pluginId) !== instance || instance.exited) return
      try {
        instance.child.postMessage({ type: 'host-reply', requestId, ...payload })
      } catch (postError) {
        try {
          instance.child.postMessage({
            type: 'host-reply',
            requestId,
            ok: false,
            code: 'host-error',
            message: postError instanceof Error ? postError.message : '宿主响应序列化失败',
          })
        } catch { /* Worker exited. */ }
      }
    }
    const { generation, ownerKey, pluginId } = instance
    const bridge = this.options.douyuBridge
    const netBridge = this.options.networkBridge
    const authBridge = this.options.authBridge
    const toolsBridge = this.options.toolsBridge
    const args = (rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) as Record<string, unknown>

    try {
      switch (method) {
        case 'net.request': {
          if (netBridge) {
            const value = await netBridge.request(ownerKey, generation, args as unknown as PluginNetRequest, parentCallId)
            reply({ ok: true, value })
            return
          }
          if (!bridge) throw new Error('网络桥接不可用')
          const value = await bridge.netRequest(generation, args as unknown as PluginNetRequest)
          reply({ ok: true, value })
          return
        }
        case 'net.abort': {
          if (typeof args.requestId === 'string') {
            netBridge?.abortRequest(ownerKey, args.requestId)
            bridge?.abortNetRequest(generation, args.requestId)
          }
          reply({ ok: true, value: null })
          return
        }
        case 'socket-send-auth': {
          const socketBridge = this.options.socketBridge
          if (!socketBridge || typeof args.socketId !== 'string' || !args.guard || typeof args.guard !== 'object') {
            reply({
              ok: true,
              value: { ok: false, code: 'auth-unavailable', message: 'WebSocket 鉴权发送桥接不可用', dispatched: false },
            })
            return
          }
          const raw = args.data
          const data = raw instanceof Uint8Array || typeof raw === 'string'
            ? raw
            : (ArrayBuffer.isView(raw) ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength) : String(raw ?? ''))
          const value = socketBridge.sendWithAuth(ownerKey, args.socketId, data, args.guard as PluginNetSocketAuthGuard)
          reply({ ok: true, value })
          return
        }
        case 'net.socketSendWithLease': {
          const sockBridge = this.options.socketBridge
          if (!sockBridge || typeof args.socketId !== 'string' || typeof args.leaseId !== 'string') {
            reply({
              ok: true,
              value: { ok: false, code: 'unavailable', message: 'WebSocket 租约写入桥接不可用', dispatched: false },
            })
            return
          }
          const rawData = args.data
          const data = rawData instanceof Uint8Array || typeof rawData === 'string'
            ? rawData
            : (ArrayBuffer.isView(rawData)
              ? new Uint8Array(rawData.buffer, rawData.byteOffset, rawData.byteLength)
              : String(rawData ?? ''))
          const value = sockBridge.sendWithLease(ownerKey, generation, args.socketId, data, args.leaseId)
          reply({ ok: true, value })
          return
        }
        case 'auth.getStatus': {
          if (!authBridge || typeof args.platform !== 'string') throw new Error('鉴权服务不可用或参数无效')
          reply({ ok: true, value: await authBridge.getStatus(args.platform) })
          return
        }
        case 'auth.getCookieHeader': {
          if (!authBridge || typeof args.platform !== 'string' || typeof args.url !== 'string') throw new Error('参数无效')
          const opts = args.options && typeof args.options === 'object' ? args.options as { accountId?: string } : undefined
          reply({ ok: true, value: await authBridge.getCookieHeader(args.platform, args.url, opts) })
          return
        }
        case 'auth.getAuthorization': {
          if (!authBridge || typeof args.platform !== 'string' || typeof args.url !== 'string') throw new Error('参数无效')
          reply({ ok: true, value: await authBridge.getAuthorization(args.platform, args.url) })
          return
        }
        case 'auth.getPlatformCredentials': {
          if (!authBridge || typeof args.platform !== 'string') throw new Error('参数无效')
          reply({ ok: true, value: await authBridge.getPlatformCredentials(args.platform, typeof args.scope === 'string' ? args.scope : undefined) })
          return
        }
        case 'tools.runYtDlp': {
          if (!toolsBridge || !args.input || typeof args.input !== 'object') throw new Error('yt-dlp 工具桥接不可用')
          const reqId = typeof args.requestId === 'string' ? args.requestId : undefined
          const value = await toolsBridge.runYtDlp(pluginId, generation, args.input as PluginYtDlpRunRequest, reqId, parentCallId)
          reply({ ok: true, value })
          return
        }
        case 'tools.abortYtDlp': {
          if (typeof args.requestId === 'string') {
            toolsBridge?.abortCall(ownerKey, args.requestId)
          }
          reply({ ok: true, value: null })
          return
        }
        case 'douyu.getAccountsSnapshot': {
          if (!bridge) throw new Error('斗鱼桥接不可用')
          reply({ ok: true, value: await bridge.getAccountsSnapshot() })
          return
        }
        case 'douyu.getTasksSnapshot': {
          if (!bridge) throw new Error('斗鱼桥接不可用')
          reply({ ok: true, value: bridge.getTasksSnapshot() })
          return
        }
        case 'douyu.isAccountReady': {
          if (!bridge || typeof args.accountId !== 'string') throw new Error('参数无效')
          reply({ ok: true, value: await bridge.isAccountReady(args.accountId) })
          return
        }
        case 'douyu.getCookieHeader': {
          if (!bridge || typeof args.accountId !== 'string' || typeof args.url !== 'string') throw new Error('参数无效')
          reply({ ok: true, value: await bridge.getCookieHeader(args.accountId, args.url) })
          return
        }
        case 'douyu.resolveRoom': {
          if (!bridge || typeof args.input !== 'string') throw new Error('房间参数无效')
          reply({ ok: true, value: await bridge.resolveRoom(args.input, pluginId) })
          return
        }
        case 'douyu.readFollowedRooms': {
          if (!bridge || typeof args.accountId !== 'string') throw new Error('账号参数无效')
          reply({ ok: true, value: await bridge.readFollowedRooms(args.accountId) })
          return
        }
        case 'douyu.inspectBalance': {
          if (!bridge || typeof args.accountId !== 'string' || typeof args.room !== 'string') throw new Error('参数无效')
          reply({ ok: true, value: await bridge.inspectBalance(args.accountId, args.room) })
          return
        }
        case 'douyu.readBadgeAges': {
          if (!bridge || typeof args.accountId !== 'string') throw new Error('账号参数无效')
          reply({ ok: true, value: await bridge.readBadgeAges(args.accountId) })
          return
        }
        case 'douyu.reportGiftPrices': {
          if (bridge && typeof args.room === 'string' && Array.isArray(args.prices)) {
            bridge.reportGiftPrices(args.room, args.prices as readonly DouyuGiftPriceItem[])
          }
          reply({ ok: true, value: null })
          return
        }
        case 'douyu.readLegacyAutomations': {
          if (!bridge) {
            reply({ ok: true, value: { exists: false } })
            return
          }
          reply({ ok: true, value: bridge.readLegacyAutomations() })
          return
        }
        case 'douyu.acquireWriteLease': {
          if (!bridge || !args.context || typeof args.context !== 'object') throw new Error('租约参数无效')
          reply({ ok: true, value: await bridge.acquireWriteLease(generation, args.context as DouyuWriteLeaseContext) })
          return
        }
        case 'douyu.cancelWriteLease': {
          if (!bridge || typeof args.operationId !== 'string') throw new Error('参数无效')
          reply({ ok: true, value: bridge.cancelWriteLease(args.operationId) })
          return
        }
        case 'douyu.releaseWriteLease': {
          if (!bridge || typeof args.leaseId !== 'string') throw new Error('参数无效')
          reply({ ok: true, value: await bridge.releaseWriteLease(args.leaseId, generation) })
          return
        }
        case 'douyu.getWriteLeaseStatus': {
          if (!bridge || typeof args.operationId !== 'string') throw new Error('参数无效')
          reply({ ok: true, value: bridge.getWriteLeaseStatus(args.operationId) })
          return
        }
        default:
          reply({ ok: false, code: 'unknown-host-method', message: `未知宿主接口: ${method}` })
      }
    } catch (error) {
      const err = error as Error & {
        code?: string
        reason?: string
        stage?: string
        status?: number
        source?: string
        dispatched?: boolean
        failure?: { code?: string; stage?: string; status?: number; source?: string }
      }
      const errorCode = typeof err?.failure?.code === 'string'
        ? err.failure.code
        : (typeof err?.code === 'string'
          ? err.code
          : (typeof err?.reason === 'string' ? err.reason : 'host-error'))
      const errorStage = typeof err?.failure?.stage === 'string'
        ? err.failure.stage
        : (typeof err?.stage === 'string' ? err.stage : undefined)
      const errorStatus = typeof err?.failure?.status === 'number'
        ? err.failure.status
        : (typeof err?.status === 'number' ? err.status : undefined)
      const errorSource = typeof err?.failure?.source === 'string'
        ? err.failure.source
        : (typeof err?.source === 'string' ? err.source : undefined)
      reply({
        ok: false,
        code: errorCode,
        message: error instanceof Error ? error.message : String(error),
        ...(errorStage ? { stage: errorStage } : {}),
        ...(errorStatus !== undefined ? { status: errorStatus } : {}),
        ...(errorSource ? { source: errorSource } : {}),
        ...(err?.dispatched !== undefined ? { dispatched: err.dispatched } : {}),
      })
    }
  }

  private appendLog(pluginId: string, level: PluginLogLevel, message: string, detail?: unknown): void {
    let bucket = this.logs.get(pluginId)
    if (!bucket) {
      bucket = []
      this.logs.set(pluginId, bucket)
    }
    bucket.push({
      timestamp: this.now(),
      pluginId,
      level,
      message,
      ...(detail !== undefined ? { detail } : {}),
    })
    if (bucket.length > MAX_LOGS_PER_PLUGIN) {
      bucket.splice(0, bucket.length - MAX_LOGS_PER_PLUGIN)
    }
    if (level === 'warn' || level === 'error') {
      try {
        this.options.onDiagnostic?.({ kind: 'log', pluginId, level, message })
      } catch { /* Isolate diagnostic hooks. */ }
    }
  }

  private publishState(): void {
    if (this.disposed) return
    this.options.onStateChanged?.(this.snapshot())
  }

  private requireSummary(pluginId: string): PluginSummary {
    const found = this.snapshot().plugins.find(item => item.id === pluginId)
    if (!found) throw new PluginManagerError('plugin-not-found', '未找到插件信息')
    return found
  }

  private ensureAlive(): void {
    if (this.disposed) throw new PluginManagerError('disposed', '插件服务已关闭')
  }
}

export type { UtilityProcess }
