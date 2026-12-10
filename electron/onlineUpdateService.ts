import fs from 'node:fs'
import { diagnosticDetails } from '../server/errorDetails'
import { lstat, open, opendir, realpath, rename, rmdir, unlink } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'
import { TextDecoder } from 'node:util'
import type { Resolver } from '../server/safeFetch'
import { compareAppVersions } from './appUpdateService'
import { PrivateJsonStore } from './privateJsonStore'
import { assertRegularPath, containedPath, privateDirectory } from './privateStorage'
import { isUpdateVersion, parseOnlineUpdateSource, verifyOnlineUpdateCatalog } from './onlineUpdateManifest'
import { readUpdateDownload, streamUpdateDownload, UpdateDownloadUnavailable, type UpdateDownloadOptions } from './updateDownload'
import { UPDATE_LIMITS, type ApplicationUpdateEntry, type OnlineUpdateCatalog, type OnlineUpdateItemState, type OnlineUpdateSource, type OnlineUpdateSourceId, type OnlineUpdateState, type SignedUpdateCatalog } from './onlineUpdateContracts'

const failure = () => new Error('在线更新的签名，版本或本地校验记录无效')
const digest = (value: Uint8Array) => createHash('sha256').update(value).digest('hex')
const textDigest = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex')
const INSTALLER_FILE_RE = /^[a-f0-9]{64}\.exe$/
const LEGACY_SELECTION_TMP_RE = /^\.selection\.json-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/
const LEGACY_SELECTION_CORRUPT_RE = /^selection\.json\.corrupt-\d+-[0-9a-f]{8}\.bak$/
const LEGACY_RELEASE_DIR_RE = /^(?:[a-f0-9]{64}|\.[a-f0-9]{64}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp)$/
const LEGACY_ASSET_FILE_RE = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(?:js|css|wasm|woff2|png|jpg|jpeg|webp|svg|ico)$/
const WINDOWS_DEVICE_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i
const LEGACY_ASSET_MAX_REL_LEN = 180
const LEGACY_CLEANUP_DEFAULT_MAX_ENTRIES = 4096
const LEGACY_CLEANUP_DEFAULT_TIME_BUDGET_MS = 500
const LEGACY_CLEANUP_DEFAULT_YIELD_EVERY = 32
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
interface StoredArchive {
  schemaVersion: 1
  latest: SignedUpdateCatalog
  applicationHigh: SignedUpdateCatalog | null
  checkedAt: number | null
}

function proof(raw: unknown, source: OnlineUpdateSource): VerifiedUpdateProof {
  const catalog = verifyOnlineUpdateCatalog(raw, source)
  const envelope = { payload: (raw as SignedUpdateCatalog).payload, signature: (raw as SignedUpdateCatalog).signature }
  return { envelope, catalog, hash: digest(Buffer.from(envelope.payload, 'base64')) }
}

/**
 * Reads persisted anti-rollback archive. Accepts both the current 4-key format and
 * legacy 5-key format (which included `frontendHigh`), validating application
 * high-water marks across all verified proofs before dropping legacy frontend proofs.
 * Subsequent checks write the 4-key format (one-way forward migration).
 */
export function readVerifiedUpdateArchive(userDataDir: string, source: OnlineUpdateSource): VerifiedUpdateArchive | null {
  const raw = new PrivateJsonStore<Record<string, unknown>>(userDataDir, 'online-updates/catalog.json').load()
  if (raw === undefined) return null
  if (!object(raw)) throw failure()
  const keys = Object.keys(raw).sort().join(',')
  const legacy = keys === 'applicationHigh,checkedAt,frontendHigh,latest,schemaVersion'
  if (!legacy && keys !== 'applicationHigh,checkedAt,latest,schemaVersion') throw failure()
  if (raw.schemaVersion !== 1 || (raw.checkedAt !== null && (!Number.isSafeInteger(raw.checkedAt) || (raw.checkedAt as number) < 0))) throw failure()
  const latest = proof(raw.latest, source)
  const frontendHigh = legacy && raw.frontendHigh !== null ? proof(raw.frontendHigh, source) : null
  const applicationHigh = raw.applicationHigh === null ? null : proof(raw.applicationHigh, source)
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

export interface LegacyFrontendCleanupOptions {
  signal?: AbortSignal
  maxEntries?: number
  timeBudgetMs?: number
  yieldEvery?: number
  now?: () => number
  /** Internal test hook invoked before ancestor re-verification. */
  onBeforeDelete?: (target: string, kind: 'file' | 'dir') => Promise<void> | void
  /** Internal test hook invoked after final async verification, immediately before unlink/rmdir. */
  onAfterVerify?: (target: string, kind: 'file' | 'dir') => Promise<void> | void
  /** Optional opendir override for unit tests verifying bounded incremental reads. */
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

/**
 * Best-effort, bounded background cleanup of deprecated `<userData>/online-updates/frontend/`.
 *
 * Security boundary (Option 1A, matching `migrateLegacyCookieDirectory`, `pruneInstallers`,
 * and `purgeTransientChromiumCaches`): operates strictly in pure Node.js over an explicit
 * legacy layout allowlist with single-entry `unlink`/`rmdir` (never recursive `rm`),
 * re-verifying ancestor `(dev, ino)` + `realpath` + non-symlink + `nlink === 1n` right
 * before every removal. Because Node.js `node:fs` exposes neither POSIX `unlinkat` nor
 * Win32 `FileDispositionInfo`, a concurrent same-UID process replacing an ancestor directory
 * in the microsecond after final verification cannot be prevented at the kernel level.
 */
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
      // Non-recursive rmdir atomically fails on non-empty directories without an extra directory scan.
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
  request?: typeof fetch
  resolve?: Resolver
  now?: () => number
}

function item(phase: OnlineUpdateItemState['phase'], message: string, entry: ApplicationUpdateEntry | null = null): OnlineUpdateItemState {
  return { phase, message, version: entry?.version ?? null,
    notes: entry?.notes ?? null, downloadedBytes: phase === 'ready' ? entry?.bytes ?? 0 : 0, totalBytes: entry?.bytes ?? null }
}

/** Downloads trusted artifacts only. Native dialogs, restart and execution stay in main. */
export class OnlineUpdateService {
  private readonly source: OnlineUpdateSource | null
  private readonly listeners = new Set<(state: OnlineUpdateState) => void>()
  private readonly lifetime = new AbortController()
  private archive: VerifiedUpdateArchive | null = null
  private readyInstaller: VerifiedUpdateProof | null = null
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
      this.checkedAt = this.archive?.checkedAt ?? null
    } catch (error) {
      this.cacheInvalid = true
      this.phase = 'error'
      this.errorDetail = diagnosticDetails(error)
      this.message = '本地更新校验记录损坏。已停止在线更新并保留原文件，当前应用仍可使用。'
    }
    if (!this.cacheInvalid) this.initial = this.restoreInstaller()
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
        new PrivateJsonStore<unknown>(this.options.userDataDir, 'online-updates/installer.json').quarantineCorrupt(this.now())
        this.pruneInstallers(null)
        keyStore.save({ schemaVersion: 1, publicKeyHash: keyHash })
      }
    } catch { /* Never mask catalog validation on unreadable source-key metadata. */ }
  }

  private removeInstallerMetadata(): void {
    try {
      const file = containedPath(this.options.userDataDir, path.join(this.options.userDataDir, 'online-updates', 'installer.json'))
      if (!fs.existsSync(file)) return
      assertRegularPath(file, false)
      fs.rmSync(file, { force: true })
    } catch { /* Best-effort stale metadata cleanup. */ }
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
    const entry = this.archive?.latest.catalog.application ?? null
    if (!entry) return item('unavailable', '暂未发布可用的完整应用更新')
    if (compareAppVersions(entry.version, this.options.currentAppVersion) <= 0) return item('current', '当前完整应用已是最新可用版本', entry)
    if (!this.options.installSupported) return item('incompatible', '此运行方式不支持应用内安装。请从发布页下载适用于当前系统的完整应用包。', entry)
    if (this.readyInstaller && same(this.readyInstaller.catalog.application, entry)) return item('ready', '安装包已下载，安装时将退出应用', entry)
    if (!entry.downloads[this.selected]) return item('incompatible', '此来源没有安装包，请尝试其他来源', entry)
    return item('available', '有可用的完整应用更新', entry)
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
      const bytes = await readWithAlias(manifestUrl, legacyUrl, this.transport(signal, UPDATE_LIMITS.catalogBytes))
      const incoming = proof(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown, this.source!)
      const previous = this.archive
      if (previous && (incoming.catalog.revision < previous.latest.catalog.revision || (incoming.catalog.revision === previous.latest.catalog.revision && incoming.hash !== previous.latest.hash))) throw failure()
      const appHigh = previous?.applicationHigh?.catalog.application
      const app = incoming.catalog.application
      if (app && appHigh && (compareAppVersions(app.version, appHigh.version) < 0 || (compareAppVersions(app.version, appHigh.version) === 0 && !same(app, appHigh)))) throw failure()
      const now = this.now()
      const archive: VerifiedUpdateArchive = {
        latest: incoming,
        applicationHigh: app ? incoming : previous?.applicationHigh ?? null,
        checkedAt: now,
      }
      signal.throwIfAborted()
      this.committing = true
      new PrivateJsonStore<StoredArchive>(this.options.userDataDir, 'online-updates/catalog.json').save({
        schemaVersion: 1,
        latest: archive.latest.envelope,
        applicationHigh: archive.applicationHigh?.envelope ?? null,
        checkedAt: now,
      })
      try {
        new PrivateJsonStore<{ schemaVersion: 1; publicKeyHash: string }>(this.options.userDataDir, 'online-updates/source-key.json')
          .save({ schemaVersion: 1, publicKeyHash: textDigest(this.source!.publicKey) })
      } catch { /* Non-fatal key fingerprint persistence. */ }
      this.archive = archive
      this.checkedAt = now
      if (this.readyInstaller && !same(this.readyInstaller.catalog.application, app)) {
        this.readyInstaller = null
        this.removeInstallerMetadata()
        this.pruneInstallers(null)
      }
      this.phase = 'idle'
      this.message = `已检查 ${labels[this.selected]}`
    })
  }

  download(): Promise<OnlineUpdateState> {
    if (this.disposed || !this.source || this.cacheInvalid || this.verifyingInstaller) return Promise.resolve(this.state())
    if (this.queuedDownload) return this.queuedDownload
    if (this.flight && this.activeOperation === 'check') {
      const expectedVersion = this.archive?.latest.catalog.application?.version ?? null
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
      const current = this.archive!.latest
      const entry = current.catalog.application!
      this.progress = item('downloading', '正在下载并验证完整安装包', entry)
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
      await this.downloadInstaller(current, signal, progress)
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
    // Once the validated artifact is atomically committed, report that result rather than
    // claiming cancellation and discarding a successfully staged update.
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

  private async restoreInstaller(): Promise<void> {
    try {
      const raw = new PrivateJsonStore<unknown>(this.options.userDataDir, 'online-updates/installer.json').load()
      if (raw === undefined) return
      if (!object(raw) || Object.keys(raw).sort().join(',') !== 'envelope,schemaVersion' || raw.schemaVersion !== 1) throw failure()
      const candidate = proof(raw.envelope, this.source!)
      const entry = candidate.catalog.application
      if (!entry || !same(entry, this.archive?.latest.catalog.application) || compareAppVersions(entry.version, this.options.currentAppVersion) <= 0) {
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
      new PrivateJsonStore<{ schemaVersion: 1; envelope: SignedUpdateCatalog }>(this.options.userDataDir, 'online-updates/installer.json').save({ schemaVersion: 1, envelope: current.envelope })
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

  async installerPath(): Promise<string> {
    if (this.disposed || this.flight || this.queuedDownload || this.verifyingInstaller || this.cacheInvalid) throw new Error('当前不能执行完整应用更新')
    this.verifyingInstaller = true
    try {
      await this.initial
      const entry = this.archive?.latest.catalog.application
      if (!this.options.installSupported || !entry || !this.readyInstaller || !same(entry, this.readyInstaller.catalog.application)
        || compareAppVersions(entry.version, this.options.currentAppVersion) <= 0) throw failure()
      if (!same(proof(this.readyInstaller.envelope, this.source!).catalog.application, entry)) throw failure()
      return await this.verifyInstaller(entry)
    } catch (error) {
      this.readyInstaller = null
      this.phase = 'error'
      this.errorDetail = diagnosticDetails(error)
      this.message = '安装包的执行前校验失败，没有启动安装程序。请重新下载。'
      throw Object.assign(new Error('安装包不可用或未通过执行前校验'), { detail: this.errorDetail })
    } finally { this.verifyingInstaller = false; this.publish() }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.lifetime.abort()
    this.controller?.abort()
    this.listeners.clear()
  }
}
