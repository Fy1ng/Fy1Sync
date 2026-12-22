import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import type { UtilityProcess } from 'electron'
import { PrivateJsonStore } from '../privateJsonStore'
import {
  mimeTypeForPluginAsset,
  parsePluginManifest,
  PluginManifestError,
  resolveInsidePluginRoot,
} from './manifest'
import { extractPluginZipToDirectory, inspectPluginZipManifest, ZipExtractError } from './zipExtract'
import type { DouyuPluginBridge } from './douyuBridge'
import type {
  DouyuGiftPriceItem,
  DouyuWriteLeaseContext,
  PluginCallResult,
  PluginEventPayload,
  PluginHostProcessState,
  PluginLogEntry,
  PluginLogLevel,
  PluginManifest,
  PluginNetRequest,
  PluginPackagePreview,
  PluginRuntimeSnapshot,
  PluginRuntimeState,
  PluginSourceKind,
  PluginSummary,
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
}

interface PluginRegistryFile {
  version: 1
  plugins: InstalledPluginRecord[]
}

interface ManagedPlugin {
  record: InstalledPluginRecord
  rootDir: string
  manifest: PluginManifest | null
  status: PluginRuntimeState
  generation: number
  lastError?: string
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
  safeMode?: boolean
  safeModeReason?: string
  douyuBridge?: DouyuPluginBridge
  forkWorker?: (entryPath: string) => PluginWorkerProcessLike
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
  private readonly registryStore: PrivateJsonStore<PluginRegistryFile>
  private readonly pluginsRoot: string
  private readonly installedRoot: string
  private readonly stagingRoot: string
  private readonly dataRoot: string
  private readonly plugins = new Map<string, ManagedPlugin>()
  private readonly logs = new Map<string, PluginLogEntry[]>()
  private readonly now: () => number

  private safeMode: boolean
  private safeModeReason?: string
  private hostState: PluginHostProcessState = 'idle'
  private hostError?: string
  private crashTimestamps: number[] = []
  private restartTimer: ReturnType<typeof setTimeout> | null = null

  private worker: PluginWorkerProcessLike | null = null
  private workerGeneration = 0
  private workerExitPromise: Promise<void> | null = null
  private intentionalStop = false
  private pendingWorkerCalls = new Map<string, {
    resolve: (res: PluginCallResult<unknown>) => void
    timer: ReturnType<typeof setTimeout>
  }>()
  private lifecycleChain: Promise<void> = Promise.resolve()
  private disposed = false

  constructor(private readonly options: PluginManagerOptions) {
    this.now = options.now ?? Date.now
    this.safeMode = Boolean(options.safeMode)
    this.safeModeReason = options.safeModeReason
    this.pluginsRoot = path.join(options.userDataDir, 'plugins')
    this.installedRoot = path.join(this.pluginsRoot, 'installed')
    this.stagingRoot = path.join(this.pluginsRoot, 'staging')
    this.dataRoot = path.join(this.pluginsRoot, 'data')
    this.registryStore = new PrivateJsonStore<PluginRegistryFile>(options.userDataDir, 'plugins/registry.json')
    this.loadRegistryFromDisk()
  }

  private loadRegistryFromDisk(): void {
    let raw: unknown
    try {
      raw = this.registryStore.load()
    } catch {
      this.registryStore.quarantineCorrupt(this.now())
      this.appendLog('host', 'warn', '插件注册表损坏，已备份原文件并重置')
      return
    }
    if (!raw || typeof raw !== 'object') return
    const parsed = raw as Partial<PluginRegistryFile>
    if (parsed.version !== 1 || !Array.isArray(parsed.plugins)) return
    for (const item of parsed.plugins) {
      if (!item || typeof item !== 'object' || typeof item.id !== 'string' || typeof item.path !== 'string') continue
      const source: PluginSourceKind = item.source === 'dev' ? 'dev' : 'installed'
      const rootDir = source === 'dev'
        ? path.resolve(item.path)
        : path.resolve(this.installedRoot, item.path)
      const record: InstalledPluginRecord = {
        id: item.id,
        source,
        path: item.path,
        enabled: Boolean(item.enabled),
        installedAt: typeof item.installedAt === 'number' ? item.installedAt : this.now(),
        updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : this.now(),
      }
      this.plugins.set(record.id, this.inspectPluginEntry(record, rootDir, 1))
    }
  }

  private saveRegistry(): void {
    const records = [...this.plugins.values()].map(entry => entry.record)
    this.registryStore.save({ version: 1, plugins: records })
  }

  private inspectPluginEntry(record: InstalledPluginRecord, rootDir: string, generation: number): ManagedPlugin {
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
      }
    } catch (error) {
      return {
        record,
        rootDir,
        manifest: null,
        status: 'error',
        generation,
        lastError: error instanceof Error ? error.message : String(error),
      }
    }
  }

  /** Activate enabled backend plugins on boot (skipped in safe mode). */
  async start(): Promise<void> {
    if (this.disposed || this.safeMode) {
      this.publishState()
      return
    }
    await this.enqueueLifecycle(async () => {
      await this.syncBackendRuntime()
    })
  }

  snapshot(): PluginRuntimeSnapshot {
    const plugins: PluginSummary[] = [...this.plugins.values()]
      .sort((a, b) => a.record.installedAt - b.record.installedAt || a.record.id.localeCompare(b.record.id))
      .map(entry => ({
        id: entry.record.id,
        name: entry.manifest?.name ?? entry.record.id,
        version: entry.manifest?.version ?? '0.0.0',
        ...(entry.manifest?.description ? { description: entry.manifest.description } : {}),
        ...(entry.manifest?.author ? { author: entry.manifest.author } : {}),
        ...(entry.manifest?.homepage ? { homepage: entry.manifest.homepage } : {}),
        ...(entry.manifest?.license ? { license: entry.manifest.license } : {}),
        source: entry.record.source,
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
        ...(entry.lastError ? { lastError: entry.lastError } : {}),
        installedAt: entry.record.installedAt,
        updatedAt: entry.record.updatedAt,
      }))
    return {
      safeMode: this.safeMode,
      ...(this.safeModeReason ? { safeModeReason: this.safeModeReason } : {}),
      hostState: this.hostState,
      ...(this.hostError ? { hostError: this.hostError } : {}),
      crashCount: this.crashTimestamps.length,
      plugins,
    }
  }

  getLogs(pluginId?: string): PluginLogEntry[] {
    if (pluginId) return [...(this.logs.get(pluginId) ?? [])]
    const all: PluginLogEntry[] = []
    for (const entries of this.logs.values()) all.push(...entries)
    return all.sort((a, b) => a.timestamp - b.timestamp).slice(-MAX_LOGS_PER_PLUGIN)
  }

  emitHostEvent(topic: string, data: unknown): void {
    if (this.disposed || !this.worker || this.hostState !== 'running') return
    try {
      this.worker.postMessage({ type: 'host-event', topic, data })
    } catch {
      // Ignore post errors if worker is already exiting.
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

    const now = this.now()
    const record: InstalledPluginRecord = {
      id: manifest.id,
      source: 'dev',
      path: resolvedDir,
      enabled: existing ? existing.record.enabled : true,
      installedAt: existing?.record.installedAt ?? now,
      updatedAt: now,
    }
    const nextGen = (existing?.generation ?? 0) + 1
    const inspected = this.inspectPluginEntry(record, resolvedDir, nextGen)
    if (inspected.status === 'error') {
      throw new PluginManagerError('invalid-manifest', inspected.lastError ?? '插件目录校验失败')
    }

    await this.enqueueLifecycle(async () => {
      if (this.plugins.has(record.id) && this.options.douyuBridge?.hasActiveWrites()) {
        throw new PluginManagerError('plugin-write-busy', '当前有正在进行的写入操作，请等待完成后再重载或替换插件')
      }
      this.plugins.set(record.id, inspected)
      this.saveRegistry()
      if (!this.safeMode && record.enabled && manifest.backend) {
        await this.restartWorkerAndLoadAll()
      } else {
        this.publishState()
      }
    })
    return this.requireSummary(record.id)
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
    // Enforce identical full-archive, manifest-budget, and exact case-sensitive entry file checks
    // across BOTH preview-confirmed installs and direct manual/drag-drop installs before touching disk.
    const preverifiedManifest = inspectPluginZipManifest(archive)
    if (expectedTarget && expectedTarget.pluginId !== preverifiedManifest.id) {
      throw new PluginManagerError('stale-plan', '插件包内容在确认前已发生变化，请关闭后重新打开核对')
    }
    this.assertExpectedInstallTarget(expectedTarget)
    fs.mkdirSync(this.stagingRoot, { recursive: true })
    fs.mkdirSync(this.installedRoot, { recursive: true })
    const stageDir = path.join(this.stagingRoot, randomUUID())
    try {
      extractPluginZipToDirectory(archive, stageDir)
      const manifestPath = resolveInsidePluginRoot(stageDir, 'plugin.json')
      if (!manifestPath || !isRegularFile(manifestPath)) {
        throw new PluginManifestError('invalid-manifest', '插件包根目录缺少 plugin.json')
      }
      const manifest = parsePluginManifest(JSON.parse(fs.readFileSync(manifestPath, 'utf8')))
      if (expectedTarget && expectedTarget.pluginId !== manifest.id) {
        throw new PluginManagerError('stale-plan', '插件包内容在确认前已发生变化，请关闭后重新打开核对')
      }
      this.assertExpectedInstallTarget(expectedTarget)
      const now = this.now()
      const initialExisting = this.plugins.get(manifest.id)
      const relInstallName = manifest.id
      const finalDir = path.join(this.installedRoot, relInstallName)
      const backupDir = path.join(this.stagingRoot, `backup-${manifest.id}-${randomUUID()}`)

      // Validate entries inside staged dir before swapping.
      const tempRecord: InstalledPluginRecord = {
        id: manifest.id,
        source: 'installed',
        path: relInstallName,
        enabled: initialExisting ? initialExisting.record.enabled : true,
        installedAt: initialExisting?.record.installedAt ?? now,
        updatedAt: now,
      }
      const preview = this.inspectPluginEntry(tempRecord, stageDir, (initialExisting?.generation ?? 0) + 1)
      if (preview.status === 'error') {
        throw new PluginManagerError('invalid-manifest', preview.lastError ?? '插件包校验失败')
      }

      await this.enqueueLifecycle(async () => {
        if (this.options.douyuBridge?.hasActiveWrites()) {
          throw new PluginManagerError('plugin-write-busy', '当前有正在进行的写入操作，请等待完成后再安装或更新插件')
        }
        // Re-verify expected target inside the serialized lifecycle queue so concurrent installs cannot slip in.
        this.assertExpectedInstallTarget(expectedTarget)
        const existing = this.plugins.get(manifest.id)
        const commitRecord: InstalledPluginRecord = {
          id: manifest.id,
          source: 'installed',
          path: relInstallName,
          enabled: existing ? existing.record.enabled : true,
          installedAt: existing?.record.installedAt ?? now,
          updatedAt: now,
        }
        // Stop worker before replacing files on Windows so open handles cannot block rename.
        const needBackendSwap = Boolean(existing?.manifest?.backend || manifest.backend)
        if (needBackendSwap && this.worker) {
          await this.stopWorker(true)
        }
        let hadBackup = false
        try {
          if (fs.existsSync(finalDir)) {
            fs.renameSync(finalDir, backupDir)
            hadBackup = true
          }
          fs.renameSync(stageDir, finalDir)
        } catch (error) {
          if (hadBackup && !fs.existsSync(finalDir) && fs.existsSync(backupDir)) {
            try { fs.renameSync(backupDir, finalDir) } catch { /* Best-effort rollback. */ }
          }
          throw error
        }
        if (hadBackup) {
          try { fs.rmSync(backupDir, { recursive: true, force: true }) } catch { /* Best-effort cleanup. */ }
        }

        const installedEntry = this.inspectPluginEntry(commitRecord, finalDir, (existing?.generation ?? 0) + 1)
        this.plugins.set(commitRecord.id, installedEntry)
        this.saveRegistry()
        if (!this.safeMode) {
          await this.syncBackendRuntime(true)
        } else {
          this.publishState()
        }
      })
      return this.requireSummary(manifest.id)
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
    if (entry.record.enabled === enabled && (!enabled || entry.status === 'enabled')) {
      return this.requireSummary(pluginId)
    }
    if (!enabled && this.options.douyuBridge?.hasActiveWrites()) {
      throw new PluginManagerError('plugin-write-busy', '插件当前有正在执行的写入操作，请等待结束后再停用')
    }

    await this.enqueueLifecycle(async () => {
      if (!enabled && this.options.douyuBridge?.hasActiveWrites()) {
        throw new PluginManagerError('plugin-write-busy', '插件当前有正在执行的写入操作，请等待结束后再停用')
      }
      entry.record.enabled = enabled
      entry.record.updatedAt = this.now()
      const refreshed = this.inspectPluginEntry(entry.record, entry.rootDir, entry.generation + 1)
      this.plugins.set(pluginId, refreshed)
      this.saveRegistry()

      if (this.safeMode) {
        this.publishState()
        return
      }
      if (!enabled && refreshed.manifest?.backend && this.worker) {
        // Restart cleanly when disabling a backend plugin so timers/caches/modules are guaranteed cleared.
        await this.syncBackendRuntime(true)
      } else {
        await this.syncBackendRuntime(false)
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

    await this.enqueueLifecycle(async () => {
      if (this.options.douyuBridge?.hasActiveWrites()) {
        throw new PluginManagerError('plugin-write-busy', '当前有正在进行的写入操作，请等待完成后再热重载')
      }
      entry.record.updatedAt = this.now()
      const refreshed = this.inspectPluginEntry(entry.record, entry.rootDir, entry.generation + 1)
      this.plugins.set(pluginId, refreshed)
      this.saveRegistry()
      this.appendLog(pluginId, 'info', `开始热重载 (第 ${refreshed.generation} 代)`)

      if (!this.safeMode && refreshed.record.enabled && refreshed.manifest?.backend) {
        await this.restartWorkerAndLoadAll()
      } else {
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

    await this.enqueueLifecycle(async () => {
      if (this.options.douyuBridge?.hasActiveWrites()) {
        throw new PluginManagerError('plugin-write-busy', '当前有正在进行的写入操作，请等待完成后再卸载')
      }
      const hadBackend = Boolean(entry.manifest?.backend)
      this.plugins.delete(pluginId)
      this.saveRegistry()
      if (hadBackend && this.worker) {
        await this.syncBackendRuntime(true)
      }
      // NEVER delete a developer's source directory on uninstall.
      if (entry.record.source === 'installed' && fs.existsSync(entry.rootDir)) {
        try { fs.rmSync(entry.rootDir, { recursive: true, force: true }) } catch { /* Best-effort cleanup. */ }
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
    await this.enqueueLifecycle(async () => {
      this.crashTimestamps = []
      this.hostError = undefined
      if (this.safeMode) {
        this.publishState()
        return
      }
      await this.restartWorkerAndLoadAll()
    })
    return this.snapshot()
  }

  /** Invoke an RPC method registered by a running backend plugin. */
  async invokePlugin(pluginId: string, method: string, args: unknown): Promise<PluginCallResult<unknown>> {
    if (this.disposed) return { ok: false, code: 'service-closed', message: '插件宿主已关闭' }
    if (this.safeMode) return { ok: false, code: 'plugin-safe-mode', message: '安全模式下已暂停插件运行' }
    const entry = this.plugins.get(pluginId)
    if (!entry || !entry.record.enabled || !entry.manifest?.backend) {
      return { ok: false, code: 'plugin-disabled', message: '目标插件未启用或没有后端模块' }
    }
    if (this.hostState === 'faulted') {
      return { ok: false, code: 'plugin-host-unavailable', message: this.hostError ?? '插件后端宿主已暂停，请在「设置 > 插件」重启宿主' }
    }
    if (!this.worker || this.hostState !== 'running') {
      await this.enqueueLifecycle(async () => {
        await this.syncBackendRuntime(false)
      })
    }
    if (!this.worker || this.hostState !== 'running') {
      return { ok: false, code: 'plugin-host-unavailable', message: this.hostError ?? '插件后端宿主当前不可用' }
    }
    const res = await this.callWorker('invoke', { pluginId, method, args })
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
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    await this.stopWorker(true)
    this.options.douyuBridge?.dispose()
  }

  private async enqueueLifecycle<T>(work: () => Promise<T>): Promise<T> {
    const run = this.lifecycleChain.then(work, work)
    this.lifecycleChain = run.then(() => undefined, () => undefined)
    return run
  }

  private enabledBackendPlugins(): ManagedPlugin[] {
    return [...this.plugins.values()].filter(
      entry => entry.record.enabled && entry.manifest?.backend && entry.status !== 'error',
    )
  }

  private async syncBackendRuntime(forceRestart = false): Promise<void> {
    if (this.disposed || this.safeMode) return
    const activeBackends = this.enabledBackendPlugins()
    if (activeBackends.length === 0) {
      if (this.worker) await this.stopWorker(true)
      this.hostState = 'idle'
      this.hostError = undefined
      this.publishState()
      return
    }
    if (forceRestart || !this.worker || this.hostState !== 'running') {
      await this.restartWorkerAndLoadAll()
      return
    }
    for (const entry of activeBackends) {
      await this.loadPluginIntoCurrentWorker(entry)
    }
    this.publishState()
  }

  private async restartWorkerAndLoadAll(): Promise<void> {
    if (this.disposed || this.safeMode) return
    const activeBackends = this.enabledBackendPlugins()
    this.hostState = 'restarting'
    this.publishState()
    if (this.worker) {
      await this.stopWorker(true)
    }
    if (activeBackends.length === 0) {
      this.hostState = 'idle'
      this.hostError = undefined
      this.publishState()
      return
    }
    await this.spawnWorker()
    if ((this.hostState as PluginHostProcessState) !== 'running') {
      this.publishState()
      return
    }
    for (const entry of activeBackends) {
      await this.loadPluginIntoCurrentWorker(entry)
    }
    this.publishState()
  }

  private async spawnWorker(): Promise<void> {
    this.hostState = 'starting'
    this.hostError = undefined
    this.intentionalStop = false
    const generation = ++this.workerGeneration

    let child: PluginWorkerProcessLike
    try {
      if (this.options.forkWorker) {
        child = this.options.forkWorker(this.options.workerEntryPath)
      } else {
        const electron = await import('electron')
        child = electron.utilityProcess.fork(this.options.workerEntryPath, [], {
          serviceName: 'fy1sync-plugin-host',
          stdio: 'pipe',
        }) as unknown as PluginWorkerProcessLike
      }
    } catch (error) {
      this.hostState = 'faulted'
      this.hostError = error instanceof Error ? error.message : '无法启动插件后端子进程'
      this.appendLog('host', 'error', this.hostError)
      return
    }

    let stderrTail = ''
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderrTail = (stderrTail + String(chunk)).slice(-2048)
    })

    let resolveExit!: () => void
    const exitPromise = new Promise<void>((resolve) => { resolveExit = resolve })
    this.worker = child
    this.workerExitPromise = exitPromise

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
      if (this.worker !== child) return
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
        const pending = this.pendingWorkerCalls.get(msg.requestId)
        if (!pending) return
        this.pendingWorkerCalls.delete(msg.requestId)
        clearTimeout(pending.timer)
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
      if (msg.type === 'plugin-event' && typeof msg.pluginId === 'string' && typeof msg.topic === 'string') {
        this.options.onPluginEvent?.({ pluginId: msg.pluginId, topic: msg.topic, data: msg.data })
        return
      }
      if (msg.type === 'log' && typeof msg.pluginId === 'string' && typeof msg.message === 'string') {
        const level: PluginLogLevel = msg.level === 'error' || msg.level === 'warn' ? msg.level : 'info'
        this.appendLog(msg.pluginId, level, msg.message, msg.detail)
        return
      }
      if (msg.type === 'host-call' && typeof msg.requestId === 'string' && typeof msg.method === 'string') {
        void this.handleWorkerHostCall(child, generation, msg.requestId, msg.method, msg.args)
      }
    })

    child.once('exit', (code) => {
      clearTimeout(readyTimer)
      if (!readySettled) {
        readySettled = true
        rejectReady(new Error(`插件后端子进程在就绪前退出 (code=${code})`))
      }
      if (this.worker === child) {
        this.worker = null
        this.workerExitPromise = null
      }
      this.options.douyuBridge?.onWorkerGenerationExit(generation)
      this.rejectAllPendingWorkerCalls('插件后端宿主已重启')
      resolveExit()

      if (this.intentionalStop || this.disposed) return
      this.handleUnexpectedWorkerExit(code, stderrTail)
    })

    try {
      await readyPromise
      if (this.worker === child && !this.disposed) {
        this.hostState = 'running'
        this.hostError = undefined
      }
    } catch (error) {
      this.hostError = error instanceof Error ? error.message : '插件后端启动失败'
      this.hostState = 'faulted'
      this.appendLog('host', 'error', this.hostError, stderrTail || undefined)
      await this.stopWorker(true)
    }
  }

  private handleUnexpectedWorkerExit(code: number, stderrTail: string): void {
    const now = this.now()
    this.crashTimestamps = this.crashTimestamps.filter(ts => now - ts <= CRASH_WINDOW_MS)
    this.crashTimestamps.push(now)
    this.appendLog('host', 'error', `插件后端子进程意外退出 (code=${code})`, stderrTail || undefined)

    if (this.crashTimestamps.length >= MAX_CRASHES_IN_WINDOW) {
      this.hostState = 'faulted'
      this.hostError = `插件后端在 60 秒内连续崩溃 ${this.crashTimestamps.length} 次，已自动暂停。请禁用异常插件后点击「重启插件宿主」。`
      this.publishState()
      return
    }

    this.hostState = 'restarting'
    this.hostError = `插件后端异常退出，正在自动恢复 (第 ${this.crashTimestamps.length} 次)…`
    this.publishState()

    const backoffMs = Math.min(4_000, 400 * (2 ** (this.crashTimestamps.length - 1)))
    if (this.restartTimer) clearTimeout(this.restartTimer)
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null
      if (this.disposed || this.safeMode) return
      void this.enqueueLifecycle(async () => {
        await this.restartWorkerAndLoadAll()
      })
    }, backoffMs)
  }

  private async stopWorker(intentional: boolean): Promise<void> {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    const child = this.worker
    const exitPromise = this.workerExitPromise
    if (!child || !exitPromise) return

    this.intentionalStop = intentional
    const shutdownResult = Promise.race([
      this.callWorker('shutdown', {}, 1_500),
      new Promise<void>(resolve => setTimeout(resolve, 1_500)),
    ])
    await shutdownResult
    if (this.worker === child) {
      try { child.kill() } catch { /* Already exited. */ }
    }
    await Promise.race([
      exitPromise,
      new Promise<void>(resolve => setTimeout(resolve, WORKER_STOP_TIMEOUT_MS)),
    ])
    this.rejectAllPendingWorkerCalls('插件后端已停止')
  }

  private async loadPluginIntoCurrentWorker(entry: ManagedPlugin): Promise<void> {
    if (!entry.manifest?.backend || !this.worker) return
    const entryAbs = resolveInsidePluginRoot(entry.rootDir, entry.manifest.backend)
    if (!entryAbs) {
      entry.status = 'error'
      entry.lastError = '后端入口路径无效'
      return
    }
    const dataDir = path.join(this.dataRoot, entry.record.id)
    const result = await this.callWorker('load', {
      pluginId: entry.record.id,
      entryPath: entryAbs,
      dataDir,
      manifest: entry.manifest,
    })
    if (result.ok) {
      entry.status = 'enabled'
      entry.lastError = undefined
    } else {
      entry.status = 'error'
      entry.lastError = result.message
      this.appendLog(entry.record.id, 'error', `后端加载失败: ${result.message}`)
    }
  }

  private callWorker(
    type: 'load' | 'unload' | 'invoke' | 'shutdown',
    payload: Record<string, unknown>,
    timeoutMs = WORKER_INVOKE_TIMEOUT_MS,
  ): Promise<PluginCallResult<unknown>> {
    const child = this.worker
    if (!child) {
      return Promise.resolve({ ok: false, code: 'plugin-host-unavailable', message: '插件后端未运行' })
    }
    const requestId = randomUUID()
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingWorkerCalls.delete(requestId)
        resolve({ ok: false, code: 'timeout', message: '插件响应超时' })
      }, timeoutMs)
      this.pendingWorkerCalls.set(requestId, { resolve, timer })
      try {
        child.postMessage({ type, requestId, ...payload })
      } catch (error) {
        this.pendingWorkerCalls.delete(requestId)
        clearTimeout(timer)
        resolve({
          ok: false,
          code: 'ipc-failed',
          message: error instanceof Error ? error.message : '无法向插件宿主发送消息',
        })
      }
    })
  }

  private rejectAllPendingWorkerCalls(message: string): void {
    for (const [id, pending] of [...this.pendingWorkerCalls.entries()]) {
      this.pendingWorkerCalls.delete(id)
      clearTimeout(pending.timer)
      pending.resolve({ ok: false, code: 'host-restarted', message })
    }
  }

  private async handleWorkerHostCall(
    child: PluginWorkerProcessLike,
    generation: number,
    requestId: string,
    method: string,
    rawArgs: unknown,
  ): Promise<void> {
    const reply = (payload: Record<string, unknown>) => {
      if (this.worker !== child) return
      try {
        child.postMessage({ type: 'host-reply', requestId, ...payload })
      } catch (postError) {
        try {
          child.postMessage({
            type: 'host-reply',
            requestId,
            ok: false,
            code: 'host-error',
            message: postError instanceof Error ? postError.message : '宿主响应序列化失败',
          })
        } catch { /* Worker exited. */ }
      }
    }
    const bridge = this.options.douyuBridge
    const args = (rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) as Record<string, unknown>

    try {
      switch (method) {
        case 'net.request': {
          if (!bridge) throw new Error('网络桥接不可用')
          const value = await bridge.netRequest(generation, args as unknown as PluginNetRequest)
          reply({ ok: true, value })
          return
        }
        case 'net.abort': {
          if (typeof args.requestId === 'string') bridge?.abortNetRequest(generation, args.requestId)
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
          reply({ ok: true, value: await bridge.resolveRoom(args.input) })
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
      const err = error as Error & { code?: string; dispatched?: boolean }
      reply({
        ok: false,
        code: typeof err?.code === 'string' ? err.code : 'host-error',
        message: error instanceof Error ? error.message : String(error),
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
