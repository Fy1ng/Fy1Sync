import fs from 'node:fs'
import { diagnosticDetails } from '../server/errorDetails'
import { lstat, open, opendir, realpath, rename, rmdir, unlink } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'
import { TextDecoder } from 'node:util'
import type { Resolver } from '../server/safeFetch'
import { compareAppVersions } from './appUpdateService'
import {
  CoreSlotBusyError,
  assertRegularPhysicalPath,
  canPerformCoreSlotUpdateSync,
  containedPhysicalPath,
  hashPhysicalFileSync,
  isCoreVersionLockedFailed,
  readFailedCoreVersionsSync,
  stageAndSwitchCoreSlotSync,
  type CoreLockProvider,
  type CoreSlotId,
} from './coreSlots'
import {
  readInstallCatalogWatermarkSync,
  resetRotatedInstallCatalogWatermarkSync,
  transactInstallCatalogWatermarkSync,
  type InstallCatalogWatermarkReadResult,
} from './coreCatalogWatermark'
import {
  CoreContainerError,
  physicalFs,
  unpackCoreContainerToFiles,
  verifyPhysicalAsarMetadata,
} from './coreUpdateContainer'
import { PrivateJsonStore } from './privateJsonStore'
import { assertRegularPath, containedPath, privateDirectory } from './privateStorage'
import {
  isUpdateVersion,
  parseOnlineUpdateSource,
  verifyOnlineUpdateCatalog,
  verifyOnlineUpdateCatalogV1,
  verifyOnlineUpdateCatalogV2,
} from './onlineUpdateManifest'
import { readUpdateDownload, streamUpdateDownload, UpdateDownloadUnavailable, type UpdateDownloadOptions } from './updateDownload'
import {
  UPDATE_LIMITS,
  type ApplicationUpdateEntry,
  type CoreUpdateEntry,
  type OnlineUpdateCatalog,
  type OnlineUpdateItemState,
  type OnlineUpdateMode,
  type OnlineUpdateSource,
  type OnlineUpdateSourceId,
  type OnlineUpdateState,
  type SignedUpdateCatalog,
} from './onlineUpdateContracts'

const failure = () => new Error('在线更新的签名，版本或本地校验记录无效')

class CoreAuthorizationRevokedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CoreAuthorizationRevokedError'
  }
}
const digest = (value: Uint8Array) => createHash('sha256').update(value).digest('hex')
const textDigest = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex')
const INSTALLER_FILE_RE = /^[a-f0-9]{64}\.exe$/
const CORE_CACHE_DIR_RE = /^[a-f0-9]{64}$/
const CORE_TMP_FILE_RE = /^\.download-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/
const LEGACY_SELECTION_TMP_RE = /^\.selection\.json-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/
const LEGACY_SELECTION_CORRUPT_RE = /^selection\.json\.corrupt-\d+-[0-9a-f]{8}\.bak$/
const LEGACY_RELEASE_DIR_RE = /^(?:[a-f0-9]{64}|\.[a-f0-9]{64}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp)$/
const LEGACY_ASSET_FILE_RE = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(?:js|css|wasm|woff2|png|jpg|jpeg|webp|svg|ico)$/
const WINDOWS_DEVICE_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i
const LEGACY_ASSET_MAX_REL_LEN = 180
const LEGACY_CLEANUP_DEFAULT_MAX_ENTRIES = 4096
const LEGACY_CLEANUP_DEFAULT_TIME_BUDGET_MS = 500
const LEGACY_CLEANUP_DEFAULT_YIELD_EVERY = 32
const MAX_SEEN_NOTICE_IDS = 64
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right)
const labels = { github: 'GitHub', gitcode: 'GitCode' } as const

async function readWithAlias(url: URL, alias: URL, options: UpdateDownloadOptions): Promise<Buffer> {
  try {
    return await readUpdateDownload(url.href, options)
  } catch (error) {
    options.signal.throwIfAborted()
    if (url.href === alias.href || !(error instanceof UpdateDownloadUnavailable || error instanceof TypeError)) throw error
    return readUpdateDownload(alias.href, options)
  }
}

export interface VerifiedUpdateProof { envelope: SignedUpdateCatalog; catalog: OnlineUpdateCatalog; hash: string }
export interface VerifiedUpdateArchive {
  latest: VerifiedUpdateProof
  applicationHigh: VerifiedUpdateProof | null
  checkedAt: number | null
}
export interface VerifiedUpdateArchiveV2 {
  latest: VerifiedUpdateProof
  applicationHigh: VerifiedUpdateProof | null
  coreHigh: VerifiedUpdateProof | null
  withdrawnCoreVersion: string | null
  checkedAt: number | null
}
interface StoredArchive {
  schemaVersion: 1
  latest: SignedUpdateCatalog
  applicationHigh: SignedUpdateCatalog | null
  checkedAt: number | null
}
interface StoredArchiveV2 {
  schemaVersion: 2
  latest: SignedUpdateCatalog
  applicationHigh: SignedUpdateCatalog | null
  coreHigh: SignedUpdateCatalog | null
  withdrawnCoreVersion: string | null
  checkedAt: number | null
}
interface StagedCoreState {
  proof: VerifiedUpdateProof
  core: CoreUpdateEntry
  asarPath: string
  networkRuntimePath: string
}

function proof(raw: unknown, source: OnlineUpdateSource, expectedSchema?: 1 | 2): VerifiedUpdateProof {
  const catalog = expectedSchema === 1
    ? verifyOnlineUpdateCatalogV1(raw, source)
    : expectedSchema === 2
      ? verifyOnlineUpdateCatalogV2(raw, source)
      : verifyOnlineUpdateCatalog(raw, source)
  const envelope = { payload: (raw as SignedUpdateCatalog).payload, signature: (raw as SignedUpdateCatalog).signature }
  return { envelope, catalog, hash: digest(Buffer.from(envelope.payload, 'base64')) }
}

/**
 * Reads persisted v1 anti-rollback archive (`online-updates/catalog.json`).
 * Strictly preserves v1 schema compatibility for downgrade safety to `<= v0.9.0`.
 */
export function readVerifiedUpdateArchive(userDataDir: string, source: OnlineUpdateSource): VerifiedUpdateArchive | null {
  const raw = new PrivateJsonStore<Record<string, unknown>>(userDataDir, 'online-updates/catalog.json').load()
  if (raw === undefined) return null
  if (!object(raw)) throw failure()
  const keys = Object.keys(raw).sort().join(',')
  const legacy = keys === 'applicationHigh,checkedAt,frontendHigh,latest,schemaVersion'
  if (!legacy && keys !== 'applicationHigh,checkedAt,latest,schemaVersion') throw failure()
  if (raw.schemaVersion !== 1 || (raw.checkedAt !== null && (!Number.isSafeInteger(raw.checkedAt) || (raw.checkedAt as number) < 0))) throw failure()
  const latest = proof(raw.latest, source, 1)
  const frontendHigh = legacy && raw.frontendHigh !== null ? proof(raw.frontendHigh, source, 1) : null
  const applicationHigh = raw.applicationHigh === null ? null : proof(raw.applicationHigh, source, 1)
  if ((frontendHigh && (!frontendHigh.catalog.hasLegacyFrontend || frontendHigh.catalog.revision > latest.catalog.revision))
    || (applicationHigh && (!applicationHigh.catalog.application || applicationHigh.catalog.revision > latest.catalog.revision))
    || (latest.catalog.application && !same(latest.catalog.application, applicationHigh?.catalog.application))) throw failure()
  const proofs = [latest, frontendHigh, applicationHigh].filter((value): value is VerifiedUpdateProof => value !== null)
  for (const value of proofs) {
    if (proofs.some(other => other.catalog.revision === value.catalog.revision && other.hash !== value.hash)) throw failure()
    const app = value.catalog.application
    const highestApp = applicationHigh?.catalog.application
    if (app && (!highestApp || compareAppVersions(app.version, highestApp.version) > 0 || (compareAppVersions(app.version, highestApp.version) === 0 && !same(app, highestApp)))) throw failure()
  }
  return { latest, applicationHigh, checkedAt: raw.checkedAt as number | null }
}

/** Reads persisted v2 anti-rollback archive (`online-updates/catalog-v2.json`). */
export function readVerifiedUpdateArchiveV2(userDataDir: string, source: OnlineUpdateSource): VerifiedUpdateArchiveV2 | null {
  const raw = new PrivateJsonStore<Record<string, unknown>>(userDataDir, 'online-updates/catalog-v2.json').load()
  if (raw === undefined) return null
  if (!object(raw)) throw failure()
  const keys = Object.keys(raw).sort().join(',')
  if (keys !== 'applicationHigh,checkedAt,coreHigh,latest,schemaVersion,withdrawnCoreVersion') throw failure()
  if (raw.schemaVersion !== 2
    || (raw.checkedAt !== null && (!Number.isSafeInteger(raw.checkedAt) || (raw.checkedAt as number) < 0))
    || (raw.withdrawnCoreVersion !== null && !isUpdateVersion(raw.withdrawnCoreVersion))) {
    throw failure()
  }
  const latest = proof(raw.latest, source, 2)
  const applicationHigh = raw.applicationHigh === null ? null : proof(raw.applicationHigh, source, 2)
  const coreHigh = raw.coreHigh === null ? null : proof(raw.coreHigh, source, 2)
  if ((applicationHigh && (!applicationHigh.catalog.application || applicationHigh.catalog.revision > latest.catalog.revision))
    || (coreHigh && (!coreHigh.catalog.core || coreHigh.catalog.revision > latest.catalog.revision))
    || (latest.catalog.application && !same(latest.catalog.application, applicationHigh?.catalog.application))
    || (latest.catalog.core && !same(latest.catalog.core, coreHigh?.catalog.core))) {
    throw failure()
  }
  const proofs = [latest, applicationHigh, coreHigh].filter((value): value is VerifiedUpdateProof => value !== null)
  for (const value of proofs) {
    if (proofs.some(other => other.catalog.revision === value.catalog.revision && other.hash !== value.hash)) throw failure()
    const app = value.catalog.application
    const highestApp = applicationHigh?.catalog.application
    if (app && (!highestApp || compareAppVersions(app.version, highestApp.version) > 0 || (compareAppVersions(app.version, highestApp.version) === 0 && !same(app, highestApp)))) throw failure()
    const core = value.catalog.core
    const highestCore = coreHigh?.catalog.core
    if (core && (!highestCore || compareAppVersions(core.version, highestCore.version) > 0 || (compareAppVersions(core.version, highestCore.version) === 0 && !same(core, highestCore)))) throw failure()
  }
  return {
    latest,
    applicationHigh,
    coreHigh,
    withdrawnCoreVersion: raw.withdrawnCoreVersion as string | null,
    checkedAt: raw.checkedAt as number | null,
  }
}

export interface LegacyFrontendCleanupOptions {
  signal?: AbortSignal
  maxEntries?: number
  timeBudgetMs?: number
  yieldEvery?: number
  now?: () => number
  onBeforeDelete?: (target: string, kind: 'file' | 'dir') => Promise<void> | void
  onAfterVerify?: (target: string, kind: 'file' | 'dir') => Promise<void> | void
  openDir?: (dirPath: string) => Promise<{ read(): Promise<{ name: string } | null>; close(): Promise<void> }>
}

export interface LegacyFrontendCleanupResult {
  removedFiles: number
  removedDirs: number
  skipped: number
  removedRoot: boolean
  budgetExceeded: boolean
  aborted: boolean
  anchorFailed: boolean
}

interface DirAnchor {
  path: string
  realPath: string
  dev: bigint
  ino: bigint
}

function isLegacyAssetFileName(name: string): boolean {
  const relative = `assets/${name}`
  return relative.length <= LEGACY_ASSET_MAX_REL_LEN && LEGACY_ASSET_FILE_RE.test(name) && !WINDOWS_DEVICE_NAME_RE.test(name)
}

function isLegacySelectionFileName(name: string): boolean {
  return name === 'selection.json' || LEGACY_SELECTION_TMP_RE.test(name) || LEGACY_SELECTION_CORRUPT_RE.test(name)
}

function isWithinCanonical(parentReal: string, childReal: string): boolean {
  const relative = path.relative(parentReal, childReal)
  return Boolean(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

async function anchorDir(parent: DirAnchor | null, targetPath: string): Promise<DirAnchor | null> {
  try {
    const resolved = path.resolve(targetPath)
    const info = await lstat(resolved, { bigint: true })
    if (info.isSymbolicLink() || !info.isDirectory()) return null
    const canonical = await realpath(resolved)
    if (parent && !isWithinCanonical(parent.realPath, canonical)) return null
    return { path: resolved, realPath: canonical, dev: info.dev, ino: info.ino }
  } catch {
    return null
  }
}

async function verifyAnchorChain(chain: readonly DirAnchor[]): Promise<boolean> {
  for (let index = 0; index < chain.length; index++) {
    const anchor = chain[index]!
    try {
      const info = await lstat(anchor.path, { bigint: true })
      if (info.isSymbolicLink() || !info.isDirectory() || info.dev !== anchor.dev || info.ino !== anchor.ino) return false
      const canonical = await realpath(anchor.path)
      if (canonical !== anchor.realPath) return false
      if (index > 0 && !isWithinCanonical(chain[index - 1]!.realPath, canonical)) return false
    } catch {
      return false
    }
  }
  return true
}

export async function cleanupLegacyFrontendUpdates(
  userDataDir: string,
  options: LegacyFrontendCleanupOptions = {},
): Promise<LegacyFrontendCleanupResult> {
  const result: LegacyFrontendCleanupResult = {
    removedFiles: 0, removedDirs: 0, skipped: 0, removedRoot: false,
    budgetExceeded: false, aborted: false, anchorFailed: false,
  }
  const now = options.now ?? Date.now
  const startedAt = now()
  const maxEntries = Math.max(1, options.maxEntries ?? LEGACY_CLEANUP_DEFAULT_MAX_ENTRIES)
  const timeBudgetMs = Math.max(1, options.timeBudgetMs ?? LEGACY_CLEANUP_DEFAULT_TIME_BUDGET_MS)
  const yieldEvery = Math.max(1, options.yieldEvery ?? LEGACY_CLEANUP_DEFAULT_YIELD_EVERY)
  const openDir = options.openDir ?? opendir
  let inspected = 0

  const stopBeforeAction = (): boolean => {
    if (options.signal?.aborted) { result.aborted = true; return true }
    if (result.anchorFailed) return true
    if (now() - startedAt >= timeBudgetMs) { result.budgetExceeded = true; return true }
    return false
  }
  const stopBeforeRead = (): boolean => {
    if (stopBeforeAction()) return true
    if (inspected >= maxEntries) { result.budgetExceeded = true; return true }
    return false
  }
  const accountEntry = async (): Promise<boolean> => {
    inspected += 1
    if (inspected % yieldEvery === 0) {
      await new Promise<void>(resolve => setImmediate(resolve))
      if (stopBeforeAction()) return false
    }
    return !stopBeforeAction()
  }

  const removeRegularFile = async (chain: readonly DirAnchor[], name: string): Promise<boolean> => {
    if (stopBeforeAction()) return false
    const parent = chain[chain.length - 1]!
    const target = path.join(parent.path, name)
    if (options.onBeforeDelete) await options.onBeforeDelete(target, 'file')
    if (stopBeforeAction()) return false
    if (!await verifyAnchorChain(chain)) { result.anchorFailed = true; return false }
    try {
      const info = await lstat(target, { bigint: true })
      if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1n) { result.skipped += 1; return false }
      const canonical = await realpath(target)
      if (!isWithinCanonical(parent.realPath, canonical)) { result.anchorFailed = true; return false }
      if (options.onAfterVerify) await options.onAfterVerify(target, 'file')
      if (stopBeforeAction()) return false
      await unlink(target)
      result.removedFiles += 1
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return true
      result.skipped += 1
      return false
    }
  }

  const removeEmptyDir = async (chain: readonly DirAnchor[]): Promise<boolean> => {
    if (stopBeforeAction()) return false
    const targetAnchor = chain[chain.length - 1]!
    if (options.onBeforeDelete) await options.onBeforeDelete(targetAnchor.path, 'dir')
    if (stopBeforeAction()) return false
    if (!await verifyAnchorChain(chain)) { result.anchorFailed = true; return false }
    if (options.onAfterVerify) await options.onAfterVerify(targetAnchor.path, 'dir')
    if (stopBeforeAction()) return false
    try {
      await rmdir(targetAnchor.path)
      result.removedDirs += 1
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return true
      return false
    }
  }

  const walkDir = async (
    chain: readonly DirAnchor[],
    handleEntry: (name: string) => Promise<void>,
  ): Promise<boolean> => {
    if (stopBeforeRead()) return false
    if (!await verifyAnchorChain(chain)) { result.anchorFailed = true; return false }
    if (stopBeforeRead()) return false
    let dir: { read(): Promise<{ name: string } | null>; close(): Promise<void> } | undefined
    try {
      dir = await openDir(chain[chain.length - 1]!.path)
      for (;;) {
        if (stopBeforeRead()) return false
        const entry = await dir.read()
        if (!entry) break
        if (!await accountEntry()) return false
        await handleEntry(entry.name)
        if (stopBeforeAction()) return false
      }
      return true
    } catch {
      return false
    } finally {
      await dir?.close().catch(() => {})
    }
  }

  const cleanAssetsDir = async (chain: readonly DirAnchor[]): Promise<void> => {
    const completed = await walkDir(chain, async name => {
      if (!isLegacyAssetFileName(name)) { result.skipped += 1; return }
      await removeRegularFile(chain, name)
    })
    if (completed) await removeEmptyDir(chain)
  }

  const cleanClientDir = async (chain: readonly DirAnchor[]): Promise<void> => {
    const completed = await walkDir(chain, async name => {
      if (name === 'index.html') {
        await removeRegularFile(chain, name)
      } else if (name === 'assets') {
        const assetsAnchor = await anchorDir(chain[chain.length - 1]!, path.join(chain[chain.length - 1]!.path, name))
        if (!assetsAnchor) { result.skipped += 1; return }
        await cleanAssetsDir([...chain, assetsAnchor])
      } else {
        result.skipped += 1
      }
    })
    if (completed) await removeEmptyDir(chain)
  }

  const cleanReleaseDir = async (chain: readonly DirAnchor[]): Promise<void> => {
    const completed = await walkDir(chain, async name => {
      if (name === 'proof.json' || name === 'bundle.json') {
        await removeRegularFile(chain, name)
      } else if (name === 'client') {
        const clientAnchor = await anchorDir(chain[chain.length - 1]!, path.join(chain[chain.length - 1]!.path, name))
        if (!clientAnchor) { result.skipped += 1; return }
        await cleanClientDir([...chain, clientAnchor])
      } else {
        result.skipped += 1
      }
    })
    if (completed) await removeEmptyDir(chain)
  }

  const cleanReleasesDir = async (chain: readonly DirAnchor[]): Promise<void> => {
    const completed = await walkDir(chain, async name => {
      if (!LEGACY_RELEASE_DIR_RE.test(name)) { result.skipped += 1; return }
      const releaseAnchor = await anchorDir(chain[chain.length - 1]!, path.join(chain[chain.length - 1]!.path, name))
      if (!releaseAnchor) { result.skipped += 1; return }
      await cleanReleaseDir([...chain, releaseAnchor])
    })
    if (completed) await removeEmptyDir(chain)
  }

  try {
    if (stopBeforeRead()) return result
    const rootAnchor = await anchorDir(null, userDataDir)
    if (!rootAnchor) return result
    const updatesAnchor = await anchorDir(rootAnchor, path.join(rootAnchor.path, 'online-updates'))
    if (!updatesAnchor) return result
    const frontendPath = path.join(updatesAnchor.path, 'frontend')
    const frontendAnchor = await anchorDir(updatesAnchor, frontendPath)
    if (!frontendAnchor) return result
    const frontendChain = [rootAnchor, updatesAnchor, frontendAnchor]
    const completed = await walkDir(frontendChain, async name => {
      if (isLegacySelectionFileName(name)) {
        await removeRegularFile(frontendChain, name)
      } else if (name === 'releases') {
        const releasesAnchor = await anchorDir(frontendAnchor, path.join(frontendAnchor.path, name))
        if (!releasesAnchor) { result.skipped += 1; return }
        await cleanReleasesDir([...frontendChain, releasesAnchor])
      } else {
        result.skipped += 1
      }
    })
    if (completed && !stopBeforeAction()) {
      result.removedRoot = await removeEmptyDir(frontendChain)
    }
  } catch {
    // Best-effort legacy cache cleanup must never fail startup.
  }
  return result
}

export interface OnlineUpdateServiceOptions {
  userDataDir: string
  source: OnlineUpdateSource | null
  currentAppVersion: string
  installSupported: boolean
  /** Absolute install directory for Windows A/B core updates (`resources/core`). */
  installDir?: string
  /** True only on verified writable Windows NSIS installations using the A/B bootstrapper. */
  coreSupported?: boolean
  /** Live runtimeFingerprint measured from the current installation's immutable files. */
  currentRuntimeFingerprint?: string | null
  /** Currently running A/B core slot (`'a'` or `'b'`). */
  activeCoreSlot?: CoreSlotId | null
  /** Optional lock provider override for unit testing Windows pipe concurrency. */
  lockProvider?: CoreLockProvider
  /** Override NSIS HKCU registry check in isolated tests (defaults to `true` on Windows). */
  requireNsisRegistry?: boolean
  request?: typeof fetch
  resolve?: Resolver
  now?: () => number
}

export type CoreSwitchOutcome =
  | { ok: true; txId: string; targetSlot: CoreSlotId; version: string }
  | { ok: false; busy?: boolean; fallbackToFull: boolean; message: string }

function item(
  phase: OnlineUpdateItemState['phase'],
  message: string,
  entry: ApplicationUpdateEntry | null = null,
  options: { mode?: OnlineUpdateMode; totalBytes?: number | null; fallbackReason?: string | null } = {},
): OnlineUpdateItemState {
  const totalBytes = options.totalBytes !== undefined ? options.totalBytes : entry?.bytes ?? null
  return {
    phase,
    mode: options.mode ?? 'full',
    fallbackReason: options.fallbackReason ?? null,
    message,
    version: entry?.version ?? null,
    notes: entry?.notes ?? null,
    downloadedBytes: phase === 'ready' ? totalBytes ?? 0 : 0,
    totalBytes,
  }
}

function shouldAutoFallbackFromCore(error: unknown, signal: AbortSignal): { fallback: boolean; reason: string } {
  if (signal.aborted) return { fallback: false, reason: '' }
  const code = typeof (error as { code?: unknown })?.code === 'string' ? (error as { code: string }).code : ''
  if (code === 'ENOSPC' || code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
    return { fallback: false, reason: '' }
  }
  const status = (error as { status?: unknown })?.status
  if (error instanceof UpdateDownloadUnavailable && (status === 404 || status === 410)) {
    return { fallback: true, reason: '所选镜像暂缺增量更新包，已自动切换为完整安装包' }
  }
  if (error instanceof CoreContainerError) {
    if (error.code === 'aborted') return { fallback: false, reason: '' }
    return { fallback: true, reason: '增量更新包校验或解压失败，已自动切换为完整安装包' }
  }
  if (error instanceof Error && error.message === '在线更新响应内容或长度校验失败') {
    return { fallback: true, reason: '增量更新包长度校验不符，已自动切换为完整安装包' }
  }
  return { fallback: false, reason: '' }
}

/** Downloads trusted artifacts only. Native dialogs, restart and execution stay in main. */
export class OnlineUpdateService {
  private readonly source: OnlineUpdateSource | null
  private readonly listeners = new Set<(state: OnlineUpdateState) => void>()
  private readonly lifetime = new AbortController()
  private archive: VerifiedUpdateArchive | null = null
  private archiveV2: VerifiedUpdateArchiveV2 | null = null
  private readyInstaller: VerifiedUpdateProof | null = null
  private readyCore: StagedCoreState | null = null
  private readonly sessionFailedCores = new Map<string, { reason: string; detail?: import('../src/core/errorDetails').ErrorDetails }>()
  private lastFallbackReason: string | null = null
  private initial: Promise<void> = Promise.resolve()
  private flight: Promise<OnlineUpdateState> | null = null
  private queuedDownload: Promise<OnlineUpdateState> | null = null
  private queuedDownloadCancelled = false
  private controller: AbortController | null = null
  private activeOperation: 'application' | 'check' | null = null
  private progress: OnlineUpdateItemState | null = null
  private committing = false
  private verifyingInstaller = false
  private disposed = false
  private cacheInvalid = false
  private selected: OnlineUpdateSourceId = 'gitcode'
  private phase: OnlineUpdateState['phase'] = 'idle'
  private message = '下载更新不会中断播放'
  private checkedAt: number | null = null
  private errorDetail?: import('../src/core/errorDetails').ErrorDetails

  constructor(private readonly options: OnlineUpdateServiceOptions) {
    this.source = parseOnlineUpdateSource(options.source)
    if (!isUpdateVersion(options.currentAppVersion)) throw failure()
    const sources = this.source?.mirrors.map(value => value.id) ?? []
    this.selected = sources.includes('gitcode') ? 'gitcode' : sources[0] ?? 'gitcode'
    if (!this.source) {
      this.phase = 'unconfigured'
      this.message = '尚未配置签名在线更新来源'
      return
    }
    try {
      const preference = new PrivateJsonStore<{ source: OnlineUpdateSourceId }>(options.userDataDir, 'online-updates/source.json').load()
      if (object(preference) && Object.keys(preference).length === 1 && sources.includes(preference.source as OnlineUpdateSourceId)) this.selected = preference.source as OnlineUpdateSourceId
    } catch { /* An invalid preference cannot replace the embedded trusted source list. */ }
    this.reconcileRotatedSourceKey()
    try {
      this.archive = readVerifiedUpdateArchive(options.userDataDir, this.source)
      this.archiveV2 = readVerifiedUpdateArchiveV2(options.userDataDir, this.source)
      this.checkedAt = Math.max(this.archive?.checkedAt ?? -1, this.archiveV2?.checkedAt ?? -1)
      if (this.checkedAt < 0) this.checkedAt = null
    } catch (error) {
      this.cacheInvalid = true
      this.phase = 'error'
      this.errorDetail = diagnosticDetails(error)
      this.message = '本地更新校验记录损坏。已停止在线更新并保留原文件，当前应用仍可使用。'
    }
    if (!this.cacheInvalid) {
      this.surfaceUnseenRollbackNotice()
      this.initial = this.restoreReadyArtifacts()
    }
  }

  /** Quarantine persisted archive metadata only when the embedded signing key itself legitimately rotated. */
  private reconcileRotatedSourceKey(): void {
    if (!this.source) return
    const keyHash = textDigest(this.source.publicKey)
    const keyStore = new PrivateJsonStore<{ schemaVersion: 1; publicKeyHash: string }>(this.options.userDataDir, 'online-updates/source-key.json')
    try {
      const stored = keyStore.load()
      if (object(stored) && stored.schemaVersion === 1 && typeof stored.publicKeyHash === 'string'
        && /^[a-f0-9]{64}$/.test(stored.publicKeyHash) && stored.publicKeyHash !== keyHash) {
        new PrivateJsonStore<StoredArchive>(this.options.userDataDir, 'online-updates/catalog.json').quarantineCorrupt(this.now())
        new PrivateJsonStore<StoredArchiveV2>(this.options.userDataDir, 'online-updates/catalog-v2.json').quarantineCorrupt(this.now())
        new PrivateJsonStore<unknown>(this.options.userDataDir, 'online-updates/installer.json').quarantineCorrupt(this.now())
        new PrivateJsonStore<unknown>(this.options.userDataDir, 'online-updates/installer-v2.json').quarantineCorrupt(this.now())
        new PrivateJsonStore<unknown>(this.options.userDataDir, 'online-updates/core-staged.json').quarantineCorrupt(this.now())
        this.pruneInstallers(null)
        this.pruneStagedCoreCache(null)
        // Preserve previous publicKeyHash in source-key.json if resetting the old install watermark fails
        // (e.g. transient lock timeout) so the next startup still holds trusted rotation evidence to retry.
        const watermarkMigrated = !this.options.installDir
          || resetRotatedInstallCatalogWatermarkSync(this.options.installDir, stored.publicKeyHash, keyHash, this.options.lockProvider)
        if (watermarkMigrated) {
          keyStore.save({ schemaVersion: 1, publicKeyHash: keyHash })
        }
      }
    } catch { /* Never mask catalog validation on unreadable source-key metadata. */ }
  }

  private surfaceUnseenRollbackNotice(): void {
    if (!this.options.installDir) return
    try {
      const records = readFailedCoreVersionsSync(this.options.installDir)
      const unseen = records.filter(record =>
        (record.status === 'rolled-back' || record.status === 'failed')
        && compareAppVersions(record.version, this.options.currentAppVersion) > 0,
      )
      if (unseen.length === 0) return
      const store = new PrivateJsonStore<{ schemaVersion: 1; txIds: string[] }>(this.options.userDataDir, 'online-updates/seen-apply-notices.json')
      let seenIds: string[] = []
      try {
        const raw = store.load()
        if (object(raw) && raw.schemaVersion === 1 && Array.isArray(raw.txIds)) {
          seenIds = raw.txIds.filter((id): id is string => typeof id === 'string')
        }
      } catch { /* Treat corrupt notice log as empty. */ }
      const seenSet = new Set(seenIds)
      const fresh = unseen.filter(record => !seenSet.has(record.txId))
      if (fresh.length === 0) return
      const latest = fresh[fresh.length - 1]!
      this.lastFallbackReason = `v${latest.version} 增量更新启动失败并已自动回退，本次将使用完整安装包更新`
      this.message = this.lastFallbackReason
      const updatedIds = [...seenIds, ...fresh.map(record => record.txId)].slice(-MAX_SEEN_NOTICE_IDS)
      try { store.save({ schemaVersion: 1, txIds: updatedIds }) } catch { /* Best-effort notice persistence. */ }
    } catch { /* Never fail startup on notice tracking. */ }
  }

  private removeSingleMetadataFile(fileName: 'installer.json' | 'installer-v2.json' | 'core-staged.json'): void {
    try {
      const file = containedPath(this.options.userDataDir, path.join(this.options.userDataDir, 'online-updates', fileName))
      if (!fs.existsSync(file)) return
      assertRegularPath(file, false)
      fs.rmSync(file, { force: true })
    } catch { /* Best-effort stale metadata cleanup. */ }
  }

  private removeInstallerMetadata(): void {
    this.removeSingleMetadataFile('installer.json')
    this.removeSingleMetadataFile('installer-v2.json')
  }

  private removeStagedCoreMetadata(): void {
    this.removeSingleMetadataFile('core-staged.json')
  }

  private pruneInstallers(keepSha256: string | null): void {
    try {
      const directory = containedPath(this.options.userDataDir, path.join(this.options.userDataDir, 'online-updates', 'installers'))
      if (!fs.existsSync(directory)) return
      assertRegularPath(directory, true)
      const keepName = keepSha256 ? `${keepSha256}.exe` : null
      for (const name of fs.readdirSync(directory)) {
        if (!INSTALLER_FILE_RE.test(name) || name === keepName) continue
        try {
          const target = containedPath(this.options.userDataDir, path.join(directory, name))
          assertRegularPath(target, false)
          fs.rmSync(target, { force: true })
        } catch { /* Skip busy or external files. */ }
      }
    } catch { /* Best-effort installer cache pruning never fails updates. */ }
  }

  /** Cleans up staged core files under `<userData>/online-updates/core/` except an optional active hash. */
  pruneStagedCoreCache(keepSha256: string | null = null): void {
    try {
      const directory = containedPath(this.options.userDataDir, path.join(this.options.userDataDir, 'online-updates', 'core'))
      if (!physicalFs.existsSync(directory)) return
      assertRegularPhysicalPath(directory, true)
      for (const name of physicalFs.readdirSync(directory)) {
        if (keepSha256 && name === keepSha256) continue
        if (CORE_TMP_FILE_RE.test(name)) {
          try {
            const target = containedPath(this.options.userDataDir, path.join(directory, name))
            assertRegularPhysicalPath(target, false)
            physicalFs.rmSync(target, { force: true })
          } catch { /* Ignore busy temp file. */ }
          continue
        }
        if (!CORE_CACHE_DIR_RE.test(name)) continue
        try {
          const subDir = containedPhysicalPath(this.options.userDataDir, path.join(directory, name))
          assertRegularPhysicalPath(subDir, true)
          for (const child of physicalFs.readdirSync(subDir)) {
            if (child !== 'app.asar' && child !== 'network-runtime.cjs' && !child.endsWith('.tmp')) continue
            const childPath = containedPhysicalPath(this.options.userDataDir, path.join(subDir, child))
            assertRegularPhysicalPath(childPath, false)
            physicalFs.rmSync(childPath, { force: true })
          }
          physicalFs.rmdirSync(subDir)
        } catch { /* Skip busy or non-empty dirs. */ }
      }
    } catch { /* Best-effort staged core pruning never fails updates. */ }
  }

  private readWatermark(): InstallCatalogWatermarkReadResult {
    if (!this.options.installDir || !this.source) {
      return { status: 'missing', latestV1: null, latestV2: null, applicationHigh: null }
    }
    return readInstallCatalogWatermarkSync(this.options.installDir, this.source)
  }

  private hasVerifiedV2(watermark = this.readWatermark()): boolean {
    return Boolean(this.archiveV2 || watermark.latestV2)
  }

  private shouldQueryV2(watermark = this.readWatermark()): boolean {
    return Boolean(this.options.coreSupported || this.hasVerifiedV2(watermark))
  }

  /** Computes the highest authenticated catalog proof across v1, v2, and install-scoped watermark. */
  private effectiveState(watermark = this.readWatermark()): {
    latest: VerifiedUpdateProof | null
    maxRevision: number
    watermarkV1Proof: VerifiedUpdateProof | null
    watermarkV2Proof: VerifiedUpdateProof | null
    watermarkAppHighProof: VerifiedUpdateProof | null
  } {
    const watermarkV1Proof = watermark.latestV1 && this.source ? proof(watermark.latestV1.envelope, this.source, 1) : null
    const watermarkV2Proof = watermark.latestV2 && this.source ? proof(watermark.latestV2.envelope, this.source, 2) : null
    const watermarkAppHighProof = watermark.applicationHigh && this.source ? proof(watermark.applicationHigh.envelope, this.source) : null
    const candidates = [this.archive?.latest ?? null, this.archiveV2?.latest ?? null, watermarkV1Proof, watermarkV2Proof]
      .filter((candidate): candidate is VerifiedUpdateProof => candidate !== null)
    if (candidates.length === 0) {
      return { latest: null, maxRevision: 0, watermarkV1Proof, watermarkV2Proof, watermarkAppHighProof }
    }
    let maxRevision = 0
    for (const candidate of candidates) {
      if (candidate.catalog.revision > maxRevision) maxRevision = candidate.catalog.revision
    }
    const atMax = candidates.filter(candidate => candidate.catalog.revision === maxRevision)
    // Prefer verified v2 proof at maxRevision when both v1 and v2 are aligned at maxRevision.
    const latest = atMax.find(candidate => candidate.catalog.schemaVersion === 2) ?? atMax[0]!
    return { latest, maxRevision, watermarkV1Proof, watermarkV2Proof, watermarkAppHighProof }
  }

  /**
   * Single shared authorization gate for incremental core updates.
   * Evaluated consistently for UI presentation, download initiation, AND pre-switch slot write.
   */
  private evaluateCoreEligibility(watermark = this.readWatermark()):
    | { eligible: true; proof: VerifiedUpdateProof; core: CoreUpdateEntry; app: ApplicationUpdateEntry }
    | { eligible: false; fallbackReason: string | null } {
    if (watermark.status === 'error') {
      return { eligible: false, fallbackReason: '安装目录更新校验记录损坏，已停止增量更新' }
    }
    const { latest, maxRevision } = this.effectiveState(watermark)
    const app = latest?.catalog.application ?? null
    if (!latest || !app || compareAppVersions(app.version, this.options.currentAppVersion) <= 0 || !this.options.installSupported) {
      return { eligible: false, fallbackReason: null }
    }
    if (!this.options.coreSupported) {
      if (latest.catalog.core && this.options.installDir) {
        return { eligible: false, fallbackReason: '当前安装目录不满足增量更新条件，已自动切换为完整安装包' }
      }
      return { eligible: false, fallbackReason: null }
    }
    if (!this.options.installDir || !this.options.activeCoreSlot || !this.options.currentRuntimeFingerprint) {
      return { eligible: false, fallbackReason: '当前安装环境缺少运行基线信息，已自动切换为完整安装包' }
    }
    if (!this.archiveV2 || this.archiveV2.latest.catalog.revision < maxRevision) {
      return { eligible: false, fallbackReason: '已检测到更新版本清单状态变更，已切换为完整安装包' }
    }
    const core = this.archiveV2.latest.catalog.core
    if (!core || core.version !== app.version) {
      return { eligible: false, fallbackReason: '该版本未提供增量更新包，将使用完整安装包更新' }
    }
    if (core.runtimeFingerprint !== this.options.currentRuntimeFingerprint) {
      return { eligible: false, fallbackReason: '本次更新包含底层运行环境或组件升级，已自动切换为完整安装包' }
    }
    const sessionFail = this.sessionFailedCores.get(`${core.version}:${core.sha256}`)
    if (sessionFail) {
      return { eligible: false, fallbackReason: sessionFail.reason }
    }
    const diskFails = readFailedCoreVersionsSync(this.options.installDir)
    const locked = isCoreVersionLockedFailed(diskFails, core.version, core.sha256)
    if (locked) {
      return { eligible: false, fallbackReason: `v${core.version} 增量更新此前失败并已回退，本次将使用完整安装包更新` }
    }
    if (!core.downloads[this.selected]) {
      return { eligible: false, fallbackReason: `${labels[this.selected]} 镜像暂缺增量包，已自动切换为完整安装包` }
    }
    return { eligible: true, proof: this.archiveV2.latest, core, app }
  }

  state(): OnlineUpdateState {
    return {
      phase: this.phase, source: this.selected, availableSources: this.source?.mirrors.map(value => value.id) ?? [],
      currentAppVersion: this.options.currentAppVersion, checkedAt: this.checkedAt,
      application: this.activeOperation === 'application' && this.progress ? { ...this.progress } : this.applicationItem(),
      message: this.message,
      ...(this.errorDetail === undefined ? {} : { errorDetail: diagnosticDetails(this.errorDetail) }),
    }
  }

  subscribe(listener: (state: OnlineUpdateState) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private publish(): void {
    if (this.disposed) return
    for (const listener of this.listeners) {
      try { listener(this.state()) } catch { /* Observers cannot invalidate committed updates. */ }
    }
  }

  private applicationItem(): OnlineUpdateItemState {
    const watermark = this.readWatermark()
    if (watermark.status === 'error') {
      return item('error', '安装目录更新校验记录损坏，已停止在线更新，请使用完整安装包修复')
    }
    const { latest } = this.effectiveState(watermark)
    const entry = latest?.catalog.application ?? null
    if (!entry) return item('unavailable', '暂未发布可用的完整应用更新')
    if (compareAppVersions(entry.version, this.options.currentAppVersion) <= 0) return item('current', '当前完整应用已是最新可用版本', entry)
    if (!this.options.installSupported) return item('incompatible', '此运行方式不支持应用内安装。请从发布页下载适用于当前系统的完整应用包。', entry)

    const coreAuth = this.evaluateCoreEligibility(watermark)
    if (coreAuth.eligible && this.readyCore && same(this.readyCore.core, coreAuth.core)) {
      return item('ready', '增量更新已下载并校验，重启后即可生效', entry, {
        mode: 'core',
        totalBytes: coreAuth.core.bytes,
        fallbackReason: null,
      })
    }

    const fallbackReason = coreAuth.eligible ? this.lastFallbackReason : (coreAuth.fallbackReason ?? this.lastFallbackReason)
    if (this.readyInstaller && same(this.readyInstaller.catalog.application, entry)) {
      return item('ready', '安装包已下载，安装时将退出应用', entry, {
        mode: 'full',
        totalBytes: entry.bytes,
        fallbackReason,
      })
    }

    if (coreAuth.eligible) {
      return item('available', '有可用的增量更新', entry, {
        mode: 'core',
        totalBytes: coreAuth.core.bytes,
        fallbackReason: null,
      })
    }

    if (!entry.downloads[this.selected]) {
      return item('incompatible', '此来源没有安装包，请尝试其他来源', entry, {
        mode: 'full',
        totalBytes: entry.bytes,
        fallbackReason,
      })
    }
    return item('available', '有可用的完整应用更新', entry, {
      mode: 'full',
      totalBytes: entry.bytes,
      fallbackReason,
    })
  }

  /** Returns which delivery mode is currently ready to apply, or `null` if nothing is ready. */
  applyMode(): OnlineUpdateMode | null {
    const current = this.applicationItem()
    return current.phase === 'ready' ? current.mode : null
  }

  setSource(id: OnlineUpdateSourceId): OnlineUpdateState {
    if (!this.source?.mirrors.some(value => value.id === id)) throw new Error('该在线更新来源未配置')
    if (this.disposed || this.flight || this.queuedDownload || this.verifyingInstaller) throw new Error('正在处理在线更新，请完成后再切换来源')
    if (id === this.selected) return this.state()
    new PrivateJsonStore<{ source: OnlineUpdateSourceId }>(this.options.userDataDir, 'online-updates/source.json').save({ source: id })
    this.selected = id
    if (!this.cacheInvalid) {
      this.phase = 'idle'
      this.errorDetail = undefined
      this.message = `已选择 ${labels[id]}`
    }
    this.publish()
    return this.state()
  }

  check(): Promise<OnlineUpdateState> {
    if (this.flight && this.activeOperation !== 'check') return Promise.resolve(this.state())
    return this.run('check', async signal => {
      const mirror = this.source!.mirrors.find(value => value.id === this.selected)!
      this.phase = 'checking'
      this.message = `正在从 ${labels[this.selected]} 检查更新`
      this.publish()
      const manifestUrl = new URL(mirror.manifestUrl)
      const legacyUrl = new URL(manifestUrl)
      legacyUrl.pathname = legacyUrl.pathname.replace(/\/manifest\.txt$/, '/manifest.json')
      const v2Url = new URL(manifestUrl)
      v2Url.pathname = v2Url.pathname.replace(/\/manifest\.(?:txt|json)$/, '/manifest-v2.txt')

      const watermarkBefore = this.readWatermark()
      if (watermarkBefore.status === 'error') throw failure()
      const tryV2 = this.shouldQueryV2(watermarkBefore) && v2Url.href !== manifestUrl.href

      let incoming: VerifiedUpdateProof
      if (tryV2) {
        try {
          const bytes = await readUpdateDownload(v2Url.href, this.transport(signal, UPDATE_LIMITS.catalogBytes))
          incoming = proof(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown, this.source!, 2)
        } catch (error) {
          signal.throwIfAborted()
          const isExact404 = error instanceof UpdateDownloadUnavailable && (error as { status?: unknown }).status === 404
          if (isExact404 && !this.hasVerifiedV2(watermarkBefore)) {
            const bytes = await readWithAlias(manifestUrl, legacyUrl, this.transport(signal, UPDATE_LIMITS.catalogBytes))
            incoming = proof(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown, this.source!, 1)
          } else {
            throw error
          }
        }
      } else {
        const bytes = await readWithAlias(manifestUrl, legacyUrl, this.transport(signal, UPDATE_LIMITS.catalogBytes))
        incoming = proof(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown, this.source!, 1)
      }

      const now = this.now()
      const app = incoming.catalog.application

      const validateAndBuildCommit = (watermark: InstallCatalogWatermarkReadResult) => {
        if (watermark.status === 'error') throw failure()
        if (incoming.catalog.schemaVersion === 1 && this.hasVerifiedV2(watermark)) {
          // Another profile established v2 trust while this check was in flight; reject v1 downgrade.
          throw failure()
        }
        const effective = this.effectiveState(watermark)
        const highestApps = [
          this.archive?.applicationHigh?.catalog.application ?? null,
          this.archiveV2?.applicationHigh?.catalog.application ?? null,
          effective.watermarkAppHighProof?.catalog.application ?? null,
        ].filter((candidate): candidate is ApplicationUpdateEntry => candidate !== null)

        if (app) {
          for (const appHigh of highestApps) {
            const cmp = compareAppVersions(app.version, appHigh.version)
            if (cmp < 0 || (cmp === 0 && !same(app, appHigh))) throw failure()
          }
        }

        if (incoming.catalog.schemaVersion === 2) {
          const prevV2 = this.archiveV2
          if (incoming.catalog.revision < effective.maxRevision) throw failure()
          if (prevV2 && incoming.catalog.revision === prevV2.latest.catalog.revision && incoming.hash !== prevV2.latest.hash) throw failure()
          if (effective.watermarkV2Proof && incoming.catalog.revision === effective.watermarkV2Proof.catalog.revision && incoming.hash !== effective.watermarkV2Proof.hash) throw failure()
          // Equal-revision v1 -> v2 promotion requires identical `application` projection.
          if (this.archive && incoming.catalog.revision === this.archive.latest.catalog.revision && !same(app, this.archive.latest.catalog.application)) {
            throw failure()
          }
          if (effective.watermarkV1Proof && incoming.catalog.revision === effective.watermarkV1Proof.catalog.revision && !same(app, effective.watermarkV1Proof.catalog.application)) {
            throw failure()
          }

          const incomingCore = incoming.catalog.core
          const prevCoreHigh = prevV2?.coreHigh?.catalog.core ?? null
          let withdrawnCoreVersion = prevV2?.withdrawnCoreVersion ?? null
          if (incomingCore) {
            if (withdrawnCoreVersion === incomingCore.version) throw failure()
            if (prevCoreHigh) {
              const cmp = compareAppVersions(incomingCore.version, prevCoreHigh.version)
              if (cmp < 0 || (cmp === 0 && !same(incomingCore, prevCoreHigh))) throw failure()
            }
          } else {
            const prevLatestCore = prevV2?.latest.catalog.core ?? null
            if (prevLatestCore && app?.version === prevLatestCore.version) {
              withdrawnCoreVersion = prevLatestCore.version
            } else if (app === null && prevV2?.latest.catalog.application) {
              withdrawnCoreVersion = prevV2.latest.catalog.application.version
            }
          }

          const nextV2: VerifiedUpdateArchiveV2 = {
            latest: incoming,
            applicationHigh: app ? incoming : prevV2?.applicationHigh ?? null,
            coreHigh: incomingCore ? incoming : prevV2?.coreHigh ?? null,
            withdrawnCoreVersion,
            checkedAt: now,
          }
          signal.throwIfAborted()
          this.committing = true
          return {
            update: { latestV2: incoming.envelope, ...(app ? { applicationHigh: incoming.envelope } : {}) },
            persistProfile: () => {
              new PrivateJsonStore<StoredArchiveV2>(this.options.userDataDir, 'online-updates/catalog-v2.json').save({
                schemaVersion: 2,
                latest: nextV2.latest.envelope,
                applicationHigh: nextV2.applicationHigh?.envelope ?? null,
                coreHigh: nextV2.coreHigh?.envelope ?? null,
                withdrawnCoreVersion: nextV2.withdrawnCoreVersion,
                checkedAt: now,
              })
              this.archiveV2 = nextV2
            },
          }
        }

        const previous = this.archive
        if (incoming.catalog.revision < effective.maxRevision) throw failure()
        if (previous && (incoming.catalog.revision < previous.latest.catalog.revision || (incoming.catalog.revision === previous.latest.catalog.revision && incoming.hash !== previous.latest.hash))) throw failure()
        if (effective.watermarkV1Proof && incoming.catalog.revision === effective.watermarkV1Proof.catalog.revision && incoming.hash !== effective.watermarkV1Proof.hash) throw failure()
        const archive: VerifiedUpdateArchive = {
          latest: incoming,
          applicationHigh: app ? incoming : previous?.applicationHigh ?? null,
          checkedAt: now,
        }
        signal.throwIfAborted()
        this.committing = true
        return {
          update: { latestV1: incoming.envelope, ...(app ? { applicationHigh: incoming.envelope } : {}) },
          persistProfile: () => {
            new PrivateJsonStore<StoredArchive>(this.options.userDataDir, 'online-updates/catalog.json').save({
              schemaVersion: 1,
              latest: archive.latest.envelope,
              applicationHigh: archive.applicationHigh?.envelope ?? null,
              checkedAt: now,
            })
            this.archive = archive
          },
        }
      }

      if (this.options.installDir) {
        transactInstallCatalogWatermarkSync(
          this.options.installDir,
          this.source!,
          freshWatermark => {
            const prepared = validateAndBuildCommit(freshWatermark)
            return {
              update: prepared.update,
              afterWatermarkWrite: prepared.persistProfile,
              result: undefined,
            }
          },
          {
            provider: this.options.lockProvider,
            allowReadOnlyInstallDir: !this.options.coreSupported,
          },
        )
      } else {
        validateAndBuildCommit(watermarkBefore).persistProfile()
      }

      try {
        new PrivateJsonStore<{ schemaVersion: 1; publicKeyHash: string }>(this.options.userDataDir, 'online-updates/source-key.json')
          .save({ schemaVersion: 1, publicKeyHash: textDigest(this.source!.publicKey) })
      } catch { /* Non-fatal key fingerprint persistence. */ }

      this.checkedAt = now
      if (this.readyInstaller && !same(this.readyInstaller.catalog.application, app)) {
        this.readyInstaller = null
        this.removeInstallerMetadata()
        this.pruneInstallers(null)
      }
      if (this.readyCore && !same(this.readyCore.core, incoming.catalog.core)) {
        this.readyCore = null
        this.removeStagedCoreMetadata()
        this.pruneStagedCoreCache(null)
      }
      this.phase = 'idle'
      this.message = `已检查 ${labels[this.selected]}`
    })
  }

  download(): Promise<OnlineUpdateState> {
    if (this.disposed || !this.source || this.cacheInvalid || this.verifyingInstaller) return Promise.resolve(this.state())
    if (this.queuedDownload) return this.queuedDownload
    if (this.flight && this.activeOperation === 'check') {
      const expectedVersion = this.effectiveState().latest?.catalog.application?.version ?? null
      const pendingCheck = this.flight
      this.queuedDownloadCancelled = false
      const queued = pendingCheck.then(checked => {
        if (this.queuedDownload === queued) this.queuedDownload = null
        const cancelled = this.queuedDownloadCancelled
        this.queuedDownloadCancelled = false
        if (cancelled || this.disposed || !this.source || this.cacheInvalid || this.verifyingInstaller) {
          return this.state()
        }
        if (checked.phase !== 'idle') return checked
        if (expectedVersion !== null && checked.application.version !== expectedVersion) return checked
        if (checked.application.phase !== 'available') return checked
        return this.startApplicationDownload()
      })
      this.queuedDownload = queued
      return queued
    }
    return this.startApplicationDownload()
  }

  private startApplicationDownload(): Promise<OnlineUpdateState> {
    return this.run('application', async signal => {
      const available = this.applicationItem()
      if (available.phase !== 'available') return
      const watermark = this.readWatermark()
      const { latest } = this.effectiveState(watermark)
      if (!latest || !latest.catalog.application) return
      const entry = latest.catalog.application
      const coreAuth = this.evaluateCoreEligibility(watermark)

      if (coreAuth.eligible) {
        this.progress = item('downloading', '正在下载并校验增量更新', entry, {
          mode: 'core',
          totalBytes: coreAuth.core.bytes,
          fallbackReason: null,
        })
        this.phase = 'idle'
        this.message = '正在下载增量更新'
        this.publish()
        let reportedAt = 0
        const onCoreProgress = (count: number) => {
          if (!this.progress) return
          this.progress = { ...this.progress, downloadedBytes: count }
          const time = Date.now()
          if (time - reportedAt >= 100 || count === coreAuth.core.bytes) { reportedAt = time; this.publish() }
        }
        try {
          await this.downloadAndStageCore(coreAuth.proof, coreAuth.core, signal, onCoreProgress)
          this.message = '增量更新已下载，重启后即可生效'
          this.phase = 'idle'
          return
        } catch (coreError) {
          signal.throwIfAborted()
          const fallbackDecision = shouldAutoFallbackFromCore(coreError, signal)
          if (!fallbackDecision.fallback || !entry.downloads[this.selected]) {
            throw coreError
          }
          const detail = diagnosticDetails(coreError)
          this.sessionFailedCores.set(`${coreAuth.core.version}:${coreAuth.core.sha256}`, {
            reason: fallbackDecision.reason,
            detail,
          })
          this.lastFallbackReason = fallbackDecision.reason
          signal.throwIfAborted()

          // Seamlessly transition inside the same download operation (max 1 automatic fallback).
          this.progress = item('downloading', '增量包不可用，正在自动下载完整安装包', entry, {
            mode: 'full',
            totalBytes: entry.bytes,
            fallbackReason: fallbackDecision.reason,
          })
          this.phase = 'idle'
          this.message = fallbackDecision.reason
          this.publish()
          let fullReportedAt = 0
          const onFullProgress = (count: number) => {
            if (!this.progress) return
            this.progress = { ...this.progress, downloadedBytes: count }
            const time = Date.now()
            if (time - fullReportedAt >= 100 || count === entry.bytes) { fullReportedAt = time; this.publish() }
          }
          await this.downloadInstaller(latest, signal, onFullProgress)
          this.message = '完整更新已下载'
          this.phase = 'idle'
          return
        }
      }

      const fallbackReason = coreAuth.fallbackReason ?? this.lastFallbackReason
      this.progress = item('downloading', '正在下载并验证完整安装包', entry, {
        mode: 'full',
        totalBytes: entry.bytes,
        fallbackReason,
      })
      this.phase = 'idle'
      this.message = '正在下载更新'
      this.publish()
      let reportedAt = 0
      const progress = (count: number) => {
        if (!this.progress) return
        this.progress = { ...this.progress, downloadedBytes: count }
        const time = Date.now()
        if (time - reportedAt >= 100 || count === entry.bytes) { reportedAt = time; this.publish() }
      }
      await this.downloadInstaller(latest, signal, progress)
      this.message = '完整更新已下载'
      this.phase = 'idle'
    })
  }

  private run(operationKind: 'application' | 'check', operation: (signal: AbortSignal) => Promise<void>): Promise<OnlineUpdateState> {
    if (this.flight) return this.activeOperation === operationKind ? this.flight : Promise.resolve(this.state())
    if (this.disposed || !this.source || this.cacheInvalid || this.verifyingInstaller) return Promise.resolve(this.state())
    const controller = new AbortController()
    this.controller = controller
    this.activeOperation = operationKind
    this.errorDetail = undefined
    const signal = AbortSignal.any([controller.signal, this.lifetime.signal])
    const pending = Promise.resolve().then(async () => {
      await this.initial
      signal.throwIfAborted()
      await operation(signal)
    }).catch(error => {
      if (controller.signal.aborted && !this.disposed) {
        this.phase = 'idle'
        this.message = '已取消更新操作。原版本和已完成验证的更新仍保留。'
      } else {
        this.phase = 'error'
        this.errorDetail = diagnosticDetails(error)
        const unpublished = operationKind === 'check' && (error as { status?: unknown })?.status === 404
        this.message = unpublished ? '所选来源尚未发布在线更新清单。已保留原版本，可切换来源或前往发布页下载安装包。'
          : `${operationKind === 'check' ? '更新检查' : '更新下载或校验'}失败。已保留原版本和已验证缓存，请重试或手动选择其他来源。`
      }
    }).then(() => {
      this.progress = null
      this.activeOperation = null
      this.committing = false
      this.controller = null
      this.flight = null
      this.publish()
      return this.state()
    })
    this.flight = pending
    return pending
  }

  cancel(): Promise<OnlineUpdateState> {
    if (this.queuedDownload) this.queuedDownloadCancelled = true
    if (this.flight && !this.committing) this.controller?.abort()
    return this.queuedDownload ?? this.flight ?? Promise.resolve(this.state())
  }

  private transport(signal: AbortSignal, limit: number) {
    return { signal, limit, request: this.options.request, resolve: this.options.resolve }
  }

  private now(): number {
    const now = (this.options.now ?? Date.now)()
    return Number.isSafeInteger(now) && now >= 0 ? now : Date.now()
  }

  private installerFile(entry: ApplicationUpdateEntry): string {
    return containedPath(this.options.userDataDir, path.join(this.options.userDataDir, 'online-updates', 'installers', `${entry.sha256}.exe`))
  }

  private coreStageDir(core: CoreUpdateEntry): string {
    return containedPath(this.options.userDataDir, path.join(this.options.userDataDir, 'online-updates', 'core', core.sha256))
  }

  private verifyStagedCoreFilesSync(core: CoreUpdateEntry): { asarPath: string; networkRuntimePath: string } {
    const dir = this.coreStageDir(core)
    assertRegularPhysicalPath(dir, true)
    const asarPath = containedPhysicalPath(this.options.userDataDir, path.join(dir, 'app.asar'))
    const networkRuntimePath = containedPhysicalPath(this.options.userDataDir, path.join(dir, 'network-runtime.cjs'))
    const asarDigest = hashPhysicalFileSync(asarPath, UPDATE_LIMITS.coreAsarBytes)
    const runtimeDigest = hashPhysicalFileSync(networkRuntimePath, UPDATE_LIMITS.coreNetworkRuntimeBytes)
    if (asarDigest.sha256 !== core.asar.sha256 || asarDigest.bytes !== core.asar.bytes
      || runtimeDigest.sha256 !== core.networkRuntime.sha256 || runtimeDigest.bytes !== core.networkRuntime.bytes) {
      throw new CoreContainerError('staged-core-hash-mismatch', '已暂存的增量核心文件哈希校验失败')
    }
    verifyPhysicalAsarMetadata(asarPath, core.version)
    return { asarPath, networkRuntimePath }
  }

  private async verifyInstaller(entry: ApplicationUpdateEntry): Promise<string> {
    const file = this.installerFile(entry)
    assertRegularPath(file, false)
    const descriptor = await open(file, 'r')
    try {
      const before = await descriptor.stat()
      if (!before.isFile() || before.size !== entry.bytes || before.nlink !== 1) throw failure()
      const hash = createHash('sha256'), buffer = Buffer.alloc(128 * 1024)
      let size = 0
      for (;;) {
        this.lifetime.signal.throwIfAborted()
        const result = await descriptor.read(buffer, 0, buffer.length, null)
        if (!result.bytesRead) break
        size += result.bytesRead
        if (size > entry.bytes || size > UPDATE_LIMITS.installerBytes) throw failure()
        hash.update(buffer.subarray(0, result.bytesRead))
      }
      const after = await descriptor.stat()
      if (size !== entry.bytes || before.mtimeMs !== after.mtimeMs || after.size !== entry.bytes || hash.digest('hex') !== entry.sha256) throw failure()
      const currentFile = this.installerFile(entry)
      assertRegularPath(currentFile, false)
      const current = fs.statSync(currentFile)
      if (current.dev !== after.dev || current.ino !== after.ino || current.nlink !== 1 || current.size !== after.size || current.mtimeMs !== after.mtimeMs) throw failure()
      return file
    } finally { await descriptor.close() }
  }

  private async restoreReadyArtifacts(): Promise<void> {
    await this.restoreStagedCore()
    await this.restoreInstaller()
  }

  private async restoreStagedCore(): Promise<void> {
    try {
      const raw = new PrivateJsonStore<unknown>(this.options.userDataDir, 'online-updates/core-staged.json').load()
      if (raw === undefined) return
      if (!object(raw) || Object.keys(raw).sort().join(',') !== 'envelope,schemaVersion' || raw.schemaVersion !== 1) {
        this.removeStagedCoreMetadata()
        this.pruneStagedCoreCache(null)
        return
      }
      const candidate = proof(raw.envelope, this.source!, 2)
      const coreAuth = this.evaluateCoreEligibility()
      if (!coreAuth.eligible || !candidate.catalog.core || !same(candidate.catalog.core, coreAuth.core)) {
        this.removeStagedCoreMetadata()
        this.pruneStagedCoreCache(null)
        return
      }
      const verifiedPaths = this.verifyStagedCoreFilesSync(coreAuth.core)
      this.pruneStagedCoreCache(coreAuth.core.sha256)
      if (!this.disposed) {
        this.readyCore = { proof: candidate, core: coreAuth.core, ...verifiedPaths }
        this.publish()
      }
    } catch {
      this.readyCore = null
      this.removeStagedCoreMetadata()
      this.pruneStagedCoreCache(null)
    }
  }

  private async restoreInstaller(): Promise<void> {
    try {
      const watermark = this.readWatermark()
      if (watermark.status === 'error') return
      const rawV2 = new PrivateJsonStore<unknown>(this.options.userDataDir, 'online-updates/installer-v2.json').load()
      const rawV1 = rawV2 === undefined
        ? new PrivateJsonStore<unknown>(this.options.userDataDir, 'online-updates/installer.json').load()
        : undefined
      const raw = rawV2 !== undefined ? rawV2 : rawV1
      const expectedSchema: 1 | 2 = rawV2 !== undefined ? 2 : 1
      if (raw === undefined) return
      if (!object(raw) || Object.keys(raw).sort().join(',') !== 'envelope,schemaVersion' || raw.schemaVersion !== 1) throw failure()
      const candidate = proof(raw.envelope, this.source!, expectedSchema)
      const entry = candidate.catalog.application
      const currentApp = this.effectiveState(watermark).latest?.catalog.application ?? null
      if (!entry || !same(entry, currentApp) || compareAppVersions(entry.version, this.options.currentAppVersion) <= 0) {
        this.removeInstallerMetadata()
        this.pruneInstallers(null)
        return
      }
      await this.verifyInstaller(entry)
      this.pruneInstallers(entry.sha256)
      if (!this.disposed) { this.readyInstaller = candidate; this.publish() }
    } catch (error) {
      if (!this.disposed) {
        this.phase = 'error'
        this.errorDetail = diagnosticDetails(error)
        this.message = '安装包校验失败，未执行安装。请重新下载。'
        this.publish()
      }
    }
  }

  private async downloadAndStageCore(
    current: VerifiedUpdateProof,
    core: CoreUpdateEntry,
    signal: AbortSignal,
    onProgress: (bytes: number) => void,
  ): Promise<void> {
    const download = core.downloads[this.selected]
    if (!this.options.coreSupported || !download || compareAppVersions(core.version, this.options.currentAppVersion) <= 0) {
      throw new CoreContainerError('core-not-eligible', '增量更新条件不满足')
    }
    const coreRoot = privateDirectory(this.options.userDataDir, path.join(this.options.userDataDir, 'online-updates', 'core'))
    let temporary: string | null = containedPath(this.options.userDataDir, path.join(coreRoot, `.download-${randomUUID()}.tmp`))
    let descriptor: Awaited<ReturnType<typeof open>> | null = null
    try {
      descriptor = await open(temporary, 'wx', 0o600)
      const hash = createHash('sha256')
      await streamUpdateDownload(download.url, {
        ...this.transport(signal, core.bytes),
        expectedBytes: core.bytes,
        redirectOrigins: download.redirectOrigins,
        timeoutMs: 10 * 60_000,
        onProgress,
      }, async chunk => {
        let written = 0
        while (written < chunk.byteLength) {
          const result = await descriptor!.write(chunk, written, chunk.byteLength - written, null)
          if (!result.bytesWritten) throw new CoreContainerError('write-failed', '增量核心包写入失败')
          written += result.bytesWritten
        }
        hash.update(chunk)
      })
      if (hash.digest('hex') !== core.sha256) {
        throw new CoreContainerError('archive-hash-mismatch', '增量核心包哈希校验失败')
      }
      await descriptor.sync()
      await descriptor.close()
      descriptor = null
      signal.throwIfAborted()

      const stageDir = privateDirectory(this.options.userDataDir, this.coreStageDir(core))
      const asarDestPath = containedPhysicalPath(this.options.userDataDir, path.join(stageDir, 'app.asar'))
      const networkRuntimeDestPath = containedPhysicalPath(this.options.userDataDir, path.join(stageDir, 'network-runtime.cjs'))
      await unpackCoreContainerToFiles({
        archivePath: temporary,
        expectedBytes: core.bytes,
        expectedSha256: core.sha256,
        expectedAsar: core.asar,
        expectedNetworkRuntime: core.networkRuntime,
        expectedVersion: core.version,
        asarDestPath,
        networkRuntimeDestPath,
        signal,
      })

      signal.throwIfAborted()
      this.committing = true
      new PrivateJsonStore<{ schemaVersion: 1; envelope: SignedUpdateCatalog }>(this.options.userDataDir, 'online-updates/core-staged.json')
        .save({ schemaVersion: 1, envelope: current.envelope })
      this.readyCore = { proof: current, core, asarPath: asarDestPath, networkRuntimePath: networkRuntimeDestPath }
      this.pruneStagedCoreCache(core.sha256)
    } finally {
      await descriptor?.close().catch(() => {})
      if (temporary) {
        try {
          const safe = containedPath(this.options.userDataDir, temporary)
          if (fs.existsSync(safe)) { assertRegularPath(safe, false); await unlink(safe) }
        } catch { /* Best-effort temp archive cleanup. */ }
      }
    }
  }

  private async downloadInstaller(current: VerifiedUpdateProof, signal: AbortSignal, onProgress: (bytes: number) => void): Promise<void> {
    const entry = current.catalog.application!, download = entry.downloads[this.selected]!
    if (!this.options.installSupported || !download || compareAppVersions(entry.version, this.options.currentAppVersion) <= 0) throw failure()
    const directory = privateDirectory(this.options.userDataDir, path.join(this.options.userDataDir, 'online-updates', 'installers'))
    let temporary: string | null = containedPath(this.options.userDataDir, path.join(directory, `.download-${randomUUID()}.tmp`))
    let descriptor: Awaited<ReturnType<typeof open>> | null = null
    try {
      descriptor = await open(temporary, 'wx', 0o600)
      const hash = createHash('sha256')
      await streamUpdateDownload(download.url, { ...this.transport(signal, entry.bytes), expectedBytes: entry.bytes,
        redirectOrigins: download.redirectOrigins, timeoutMs: 15 * 60_000, onProgress }, async chunk => {
        let written = 0
        while (written < chunk.byteLength) {
          const result = await descriptor!.write(chunk, written, chunk.byteLength - written, null)
          if (!result.bytesWritten) throw failure()
          written += result.bytesWritten
        }
        hash.update(chunk)
      })
      if (hash.digest('hex') !== entry.sha256) throw failure()
      await descriptor.sync()
      await descriptor.close()
      descriptor = null
      signal.throwIfAborted()
      this.committing = true
      const target = this.installerFile(entry)
      if (fs.existsSync(target)) assertRegularPath(target, false)
      assertRegularPath(containedPath(this.options.userDataDir, temporary), false)
      await rename(temporary, target)
      temporary = null
      // Never write a v2 signed envelope into `installer.json` so v0.9.0 downgrades never fail restore.
      if (current.catalog.schemaVersion === 2) {
        new PrivateJsonStore<{ schemaVersion: 1; envelope: SignedUpdateCatalog }>(this.options.userDataDir, 'online-updates/installer-v2.json')
          .save({ schemaVersion: 1, envelope: current.envelope })
        this.removeSingleMetadataFile('installer.json')
      } else {
        new PrivateJsonStore<{ schemaVersion: 1; envelope: SignedUpdateCatalog }>(this.options.userDataDir, 'online-updates/installer.json')
          .save({ schemaVersion: 1, envelope: current.envelope })
        this.removeSingleMetadataFile('installer-v2.json')
      }
      this.readyInstaller = current
      this.pruneInstallers(entry.sha256)
    } finally {
      await descriptor?.close().catch(() => {})
      if (temporary) {
        try {
          const safe = containedPath(this.options.userDataDir, temporary)
          if (fs.existsSync(safe)) { assertRegularPath(safe, false); await unlink(safe) }
        } catch { /* Best-effort temporary download cleanup must never mask the primary error. */ }
      }
    }
  }

  /**
   * Pre-switch authorization, verification, inactive-slot staging, and atomic `state.json` switch.
   * On any busy/permission/integrity error, stays cleanly in-app (never crashes or exits).
   */
  async prepareAndSwitchCoreSlot(): Promise<CoreSwitchOutcome> {
    if (this.disposed || this.flight || this.queuedDownload || this.verifyingInstaller || this.cacheInvalid) {
      return { ok: false, fallbackToFull: false, message: '当前不能执行增量更新切换' }
    }
    this.verifyingInstaller = true
    try {
      await this.initial
      const coreAuth = this.evaluateCoreEligibility()
      if (!coreAuth.eligible || !this.readyCore || !same(this.readyCore.core, coreAuth.core)) {
        const message = !coreAuth.eligible && coreAuth.fallbackReason
          ? coreAuth.fallbackReason
          : '增量更新状态已过期，已自动切换为完整安装包'
        this.readyCore = null
        this.removeStagedCoreMetadata()
        this.lastFallbackReason = message
        this.phase = 'error'
        this.message = message
        return { ok: false, fallbackToFull: true, message }
      }
      const installDir = this.options.installDir!
      const activeSlot = this.options.activeCoreSlot!
      // Re-verify staged files & re-verify install directory writeability right before switching.
      const stagedPaths = this.verifyStagedCoreFilesSync(coreAuth.core)
      if (!canPerformCoreSlotUpdateSync(installDir, { requireNsisRegistry: this.options.requireNsisRegistry })) {
        const message = '安装目录缺少写入权限或安装状态已变更，已自动切换为完整安装包'
        this.sessionFailedCores.set(`${coreAuth.core.version}:${coreAuth.core.sha256}`, { reason: message })
        this.readyCore = null
        this.removeStagedCoreMetadata()
        this.lastFallbackReason = message
        this.phase = 'error'
        this.message = message
        return { ok: false, fallbackToFull: true, message }
      }
      const switched = stageAndSwitchCoreSlotSync({
        installDir,
        currentActiveSlot: activeSlot,
        stagedAsarPath: stagedPaths.asarPath,
        stagedNetworkRuntimePath: stagedPaths.networkRuntimePath,
        targetVersion: coreAuth.core.version,
        coreSha256: coreAuth.core.sha256,
        expectedAsar: coreAuth.core.asar,
        expectedNetworkRuntime: coreAuth.core.networkRuntime,
        verifyAuthorizedInsideLock: () => {
          const liveWatermark = this.readWatermark()
          if (liveWatermark.status === 'error') {
            throw new CoreAuthorizationRevokedError('安装目录更新校验记录损坏，已停止增量更新')
          }
          const liveAuth = this.evaluateCoreEligibility(liveWatermark)
          if (!liveAuth.eligible || !same(liveAuth.core, coreAuth.core)) {
            throw new CoreAuthorizationRevokedError(
              !liveAuth.eligible && liveAuth.fallbackReason
                ? liveAuth.fallbackReason
                : '检测到更新状态已撤回或变更，已取消增量更新切换',
            )
          }
        },
        provider: this.options.lockProvider,
        now: () => this.now(),
      })
      this.phase = 'idle'
      this.errorDetail = undefined
      this.message = '增量更新已准备完成，正在重启切换新版本'
      return { ok: true, txId: switched.txId, targetSlot: switched.targetSlot, version: coreAuth.core.version }
    } catch (error) {
      if (error instanceof CoreSlotBusyError) {
        this.phase = 'error'
        this.errorDetail = diagnosticDetails(error)
        this.message = error.message
        return { ok: false, busy: true, fallbackToFull: false, message: error.message }
      }
      if (error instanceof CoreAuthorizationRevokedError) {
        this.readyCore = null
        this.removeStagedCoreMetadata()
        this.lastFallbackReason = error.message
        this.phase = 'error'
        this.errorDetail = diagnosticDetails(error)
        this.message = error.message
        return { ok: false, fallbackToFull: true, message: error.message }
      }
      const detail = diagnosticDetails(error)
      const message = '增量更新写入失败，未修改当前版本，已自动切换为完整安装包'
      const currentCore = this.readyCore?.core
      if (currentCore) {
        this.sessionFailedCores.set(`${currentCore.version}:${currentCore.sha256}`, { reason: message, detail })
      }
      this.readyCore = null
      this.removeStagedCoreMetadata()
      this.lastFallbackReason = message
      this.phase = 'error'
      this.errorDetail = detail
      this.message = message
      return { ok: false, fallbackToFull: true, message }
    } finally {
      this.verifyingInstaller = false
      this.publish()
    }
  }

  async installerPath(): Promise<string> {
    if (this.disposed || this.flight || this.queuedDownload || this.verifyingInstaller || this.cacheInvalid) throw new Error('当前不能执行完整应用更新')
    this.verifyingInstaller = true
    try {
      await this.initial
      const watermarkBefore = this.readWatermark()
      if (watermarkBefore.status === 'error') throw failure()
      const entry = this.effectiveState(watermarkBefore).latest?.catalog.application
      if (!this.options.installSupported || !entry || !this.readyInstaller || !same(entry, this.readyInstaller.catalog.application)
        || compareAppVersions(entry.version, this.options.currentAppVersion) <= 0) throw failure()
      if (!same(proof(this.readyInstaller.envelope, this.source!).catalog.application, entry)) throw failure()
      const verifiedFile = await this.verifyInstaller(entry)
      // Re-verify watermark authorization after async hashing to close withdrawal TOCTOU.
      const watermarkAfter = this.readWatermark()
      if (watermarkAfter.status === 'error') throw failure()
      const latestAfter = this.effectiveState(watermarkAfter).latest?.catalog.application
      if (!latestAfter || !same(latestAfter, entry)) throw failure()
      return verifiedFile
    } catch (error) {
      this.readyInstaller = null
      this.phase = 'error'
      this.errorDetail = diagnosticDetails(error)
      this.message = '安装包的执行前校验失败，没有启动安装程序。请重新下载。'
      throw Object.assign(new Error('安装包不可用或未通过执行前校验'), { detail: this.errorDetail })
    } finally { this.verifyingInstaller = false; this.publish() }
  }

  /**
   * Synchronous commit-point authorization check run right before launching the NSIS installer inside `before-quit`.
   * Remains callable after `dispose()` (during shutdown) so withdrawals observed by any profile still abort launch.
   */
  verifyInstallerStillAuthorizedSync(expectedFile: string): boolean {
    if (this.cacheInvalid || !this.source || !this.options.installSupported || !this.readyInstaller) {
      return false
    }
    try {
      const watermark = this.readWatermark()
      if (watermark.status === 'error') return false
      const diskV1 = readVerifiedUpdateArchive(this.options.userDataDir, this.source)
      const diskV2 = readVerifiedUpdateArchiveV2(this.options.userDataDir, this.source)
      const watermarkV1Proof = watermark.latestV1 ? proof(watermark.latestV1.envelope, this.source, 1) : null
      const watermarkV2Proof = watermark.latestV2 ? proof(watermark.latestV2.envelope, this.source, 2) : null
      const candidates = [
        this.archive?.latest ?? null,
        this.archiveV2?.latest ?? null,
        diskV1?.latest ?? null,
        diskV2?.latest ?? null,
        watermarkV1Proof,
        watermarkV2Proof,
      ].filter((candidate): candidate is VerifiedUpdateProof => candidate !== null)
      if (candidates.length === 0) return false
      let maxRevision = 0
      for (const candidate of candidates) {
        if (candidate.catalog.revision > maxRevision) maxRevision = candidate.catalog.revision
      }
      const atMax = candidates.filter(candidate => candidate.catalog.revision === maxRevision)
      const latest = atMax.find(candidate => candidate.catalog.schemaVersion === 2) ?? atMax[0]!
      const entry = latest.catalog.application
      if (!entry || compareAppVersions(entry.version, this.options.currentAppVersion) <= 0) return false
      if (!same(entry, this.readyInstaller.catalog.application)) return false
      if (!same(proof(this.readyInstaller.envelope, this.source).catalog.application, entry)) return false
      const expectedPath = this.installerFile(entry)
      if (path.resolve(expectedFile) !== path.resolve(expectedPath)) return false
      assertRegularPath(expectedPath, false)
      const stat = fs.statSync(expectedPath)
      return stat.isFile() && stat.size === entry.bytes && stat.nlink === 1
    } catch {
      return false
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.lifetime.abort()
    this.controller?.abort()
    this.listeners.clear()
  }
}
