import { createHash } from 'node:crypto'
import {
  assertRegularPhysicalPath,
  coreCatalogWatermarkPath,
  readJsonBoundedSync,
  withInstallMutex,
  withNoAsar,
  writeJsonAtomicSync,
  type CoreLockProvider,
} from './coreSlots'
import { physicalFs as fs } from './coreUpdateContainer'
import { verifyOnlineUpdateCatalog } from './onlineUpdateManifest'
import { compareAppVersions } from './updateVersion'
import type { ApplicationUpdateEntry, OnlineUpdateSource, SignedUpdateCatalog } from './onlineUpdateContracts'

const MAX_WATERMARK_FILE_BYTES = 512 * 1024
const HASH64_RE = /^[a-f0-9]{64}$/
const REQUIRED_WATERMARK_KEYS = 'applicationHigh,latestV1,latestV2,publicKeyHash,schemaVersion'

export interface InstallCatalogWatermarkFile {
  schemaVersion: 1
  publicKeyHash: string
  latestV1: SignedUpdateCatalog | null
  latestV2: SignedUpdateCatalog | null
  applicationHigh: SignedUpdateCatalog | null
}

export interface InstallCatalogWatermarkEntry {
  envelope: SignedUpdateCatalog
  revision: number
  hash: string
}

export interface InstallCatalogWatermarkReadResult {
  status: 'ok' | 'missing' | 'error'
  latestV1: InstallCatalogWatermarkEntry | null
  latestV2: InstallCatalogWatermarkEntry | null
  applicationHigh: InstallCatalogWatermarkEntry | null
  error?: string
}

export type WriteInstallCatalogWatermarkResult =
  | { ok: true; watermark: InstallCatalogWatermarkReadResult }
  | { ok: false; code?: string; error: string }

function sameApplicationEntry(left: ApplicationUpdateEntry | null, right: ApplicationUpdateEntry | null): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

function parseWatermarkPayload(
  raw: unknown,
  source: OnlineUpdateSource,
): InstallCatalogWatermarkReadResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { status: 'error', latestV1: null, latestV2: null, applicationHigh: null, error: 'watermark-not-object' }
  }
  const obj = raw as Record<string, unknown>
  if (Object.keys(obj).sort().join(',') !== REQUIRED_WATERMARK_KEYS) {
    return { status: 'error', latestV1: null, latestV2: null, applicationHigh: null, error: 'watermark-invalid-keys' }
  }
  if (obj.schemaVersion !== 1 || typeof obj.publicKeyHash !== 'string' || !HASH64_RE.test(obj.publicKeyHash)) {
    return { status: 'error', latestV1: null, latestV2: null, applicationHigh: null, error: 'watermark-invalid-header' }
  }
  const keyHash = createHash('sha256').update(source.publicKey, 'utf8').digest('hex')
  if (obj.publicKeyHash !== keyHash) {
    // Never silently ignore a key mismatch without trusted rotation evidence; fail closed.
    return { status: 'error', latestV1: null, latestV2: null, applicationHigh: null, error: 'watermark-key-mismatch' }
  }
  const verifyRequiredField = (candidate: unknown, expectedSchema?: 1 | 2): {
    entry: InstallCatalogWatermarkEntry
    application: ApplicationUpdateEntry | null
  } | null => {
    if (candidate === null) return null
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
      throw new Error('watermark-invalid-entry')
    }
    const catalog = verifyOnlineUpdateCatalog(candidate, source)
    if (expectedSchema !== undefined && catalog.schemaVersion !== expectedSchema) {
      throw new Error('watermark-schema-mismatch')
    }
    const envelope = {
      payload: (candidate as SignedUpdateCatalog).payload,
      signature: (candidate as SignedUpdateCatalog).signature,
    }
    const hash = createHash('sha256').update(Buffer.from(envelope.payload, 'base64')).digest('hex')
    return {
      entry: { envelope, revision: catalog.revision, hash },
      application: catalog.application,
    }
  }
  const v1 = verifyRequiredField(obj.latestV1, 1)
  const v2 = verifyRequiredField(obj.latestV2, 2)
  const appHigh = verifyRequiredField(obj.applicationHigh)

  // A persisted watermark must contain at least one authenticated v1 or v2 catalog proof.
  if (!v1 && !v2) {
    return { status: 'error', latestV1: null, latestV2: null, applicationHigh: null, error: 'watermark-empty-proofs' }
  }

  // Cross-validate consistency across persisted watermark proofs.
  if (appHigh && !appHigh.application) {
    return { status: 'error', latestV1: null, latestV2: null, applicationHigh: null, error: 'watermark-app-high-empty' }
  }
  if (v1 && v2 && v1.entry.revision === v2.entry.revision && !sameApplicationEntry(v1.application, v2.application)) {
    return { status: 'error', latestV1: null, latestV2: null, applicationHigh: null, error: 'watermark-projection-mismatch' }
  }
  for (const item of [v1, v2]) {
    if (!item?.application) continue
    if (!appHigh?.application) {
      return { status: 'error', latestV1: null, latestV2: null, applicationHigh: null, error: 'watermark-missing-app-high' }
    }
    const cmp = compareAppVersions(appHigh.application.version, item.application.version)
    if (cmp < 0 || (cmp === 0 && !sameApplicationEntry(appHigh.application, item.application))) {
      return { status: 'error', latestV1: null, latestV2: null, applicationHigh: null, error: 'watermark-app-high-inconsistent' }
    }
  }
  return {
    status: 'ok',
    latestV1: v1?.entry ?? null,
    latestV2: v2?.entry ?? null,
    applicationHigh: appHigh?.entry ?? null,
  }
}

/**
 * Resets an old install-scoped watermark ONLY when the caller provides trusted key-rotation evidence
 * (`expectedOldKeyHash` observed in private `source-key.json`) that matches the on-disk watermark's `publicKeyHash`.
 * Returns `true` when the watermark was cleanly reset OR is already absent/migrated to `currentKeyHash`;
 * returns `false` on lock timeout, I/O error, or untrusted key mismatch so the caller preserves old-key evidence for retry.
 */
export function resetRotatedInstallCatalogWatermarkSync(
  installDir: string,
  expectedOldKeyHash: string,
  currentKeyHash: string,
  provider?: CoreLockProvider,
): boolean {
  if (!HASH64_RE.test(expectedOldKeyHash) || !HASH64_RE.test(currentKeyHash)) return false
  try {
    return withInstallMutex(installDir, () => {
      const filePath = coreCatalogWatermarkPath(installDir)
      const exists = withNoAsar(() => {
        try {
          fs.lstatSync(filePath)
          return true
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return false
          throw error
        }
      })
      if (!exists) return true
      const raw = readJsonBoundedSync(filePath, MAX_WATERMARK_FILE_BYTES)
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
      const obj = raw as Record<string, unknown>
      if (obj.schemaVersion !== 1) return false
      if (obj.publicKeyHash === currentKeyHash) return true
      if (obj.publicKeyHash !== expectedOldKeyHash) return false
      withNoAsar(() => {
        assertRegularPhysicalPath(filePath, false)
        fs.unlinkSync(filePath)
      })
      return true
    }, provider)
  } catch {
    return false
  }
}

/**
 * Reads and verifies the install-scoped authenticated catalog watermark (`resources/core/catalog-watermark.json`).
 * Distinguishes genuinely absent files (`status: 'missing'`) from corrupt/tampered/unreadable files (`status: 'error'`)
 * so callers fail closed instead of silently dropping cross-profile rollback/withdrawal protection.
 */
export function readInstallCatalogWatermarkSync(
  installDir: string,
  source: OnlineUpdateSource,
): InstallCatalogWatermarkReadResult {
  const filePath = coreCatalogWatermarkPath(installDir)
  try {
    const exists = withNoAsar(() => {
      try {
        fs.lstatSync(filePath)
        return true
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return false
        throw error
      }
    })
    if (!exists) {
      return { status: 'missing', latestV1: null, latestV2: null, applicationHigh: null }
    }
    const raw = readJsonBoundedSync(filePath, MAX_WATERMARK_FILE_BYTES)
    return parseWatermarkPayload(raw, source)
  } catch (error) {
    return {
      status: 'error',
      latestV1: null,
      latestV2: null,
      applicationHigh: null,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

function mergeWatermarkUpdate(
  existing: InstallCatalogWatermarkReadResult,
  source: OnlineUpdateSource,
  update: {
    latestV1?: SignedUpdateCatalog | null
    latestV2?: SignedUpdateCatalog | null
    applicationHigh?: SignedUpdateCatalog | null
  },
): InstallCatalogWatermarkFile {
  if (existing.status === 'error') {
    throw new Error(`watermark-corrupt: ${existing.error ?? 'unknown'}`)
  }
  const keyHash = createHash('sha256').update(source.publicKey, 'utf8').digest('hex')
  const pickHigher = (
    current: InstallCatalogWatermarkEntry | null,
    incoming: SignedUpdateCatalog | null | undefined,
    expectedSchema?: 1 | 2,
  ): SignedUpdateCatalog | null => {
    if (!incoming) return current?.envelope ?? null
    const verified = verifyOnlineUpdateCatalog(incoming, source)
    if (expectedSchema !== undefined && verified.schemaVersion !== expectedSchema) {
      return current?.envelope ?? null
    }
    if (current && verified.revision < current.revision) return current.envelope
    return { payload: incoming.payload, signature: incoming.signature }
  }
  const pickHigherApp = (
    current: InstallCatalogWatermarkEntry | null,
    incoming: SignedUpdateCatalog | null | undefined,
  ): SignedUpdateCatalog | null => {
    if (!incoming) return current?.envelope ?? null
    const verified = verifyOnlineUpdateCatalog(incoming, source)
    if (!verified.application) return current?.envelope ?? null
    if (current) {
      const curCatalog = verifyOnlineUpdateCatalog(current.envelope, source)
      if (curCatalog.application && compareAppVersions(verified.application.version, curCatalog.application.version) < 0) {
        return current.envelope
      }
      if (curCatalog.application && compareAppVersions(verified.application.version, curCatalog.application.version) === 0
        && verified.revision < curCatalog.revision) {
        return current.envelope
      }
    }
    return { payload: incoming.payload, signature: incoming.signature }
  }
  return {
    schemaVersion: 1,
    publicKeyHash: keyHash,
    latestV1: pickHigher(existing.latestV1, update.latestV1, 1),
    latestV2: pickHigher(existing.latestV2, update.latestV2, 2),
    applicationHigh: pickHigherApp(existing.applicationHigh, update.applicationHigh),
  }
}

/**
 * Serialized check-and-write transaction under the install mutex.
 * `callback(freshWatermark)` runs against the latest locked watermark; if it returns an update object,
 * the watermark file is atomically updated before running `afterWatermarkWrite` and releasing the mutex.
 */
export function transactInstallCatalogWatermarkSync<T>(
  installDir: string,
  source: OnlineUpdateSource,
  callback: (freshWatermark: InstallCatalogWatermarkReadResult) => {
    update?: {
      latestV1?: SignedUpdateCatalog | null
      latestV2?: SignedUpdateCatalog | null
      applicationHigh?: SignedUpdateCatalog | null
    }
    afterWatermarkWrite?: () => void
    result: T
  },
  options: { provider?: CoreLockProvider; allowReadOnlyInstallDir?: boolean } = {},
): T {
  return withInstallMutex(installDir, () => {
    const existing = readInstallCatalogWatermarkSync(installDir, source)
    const outcome = callback(existing)
    if (outcome.update) {
      const payload = mergeWatermarkUpdate(existing, source, outcome.update)
      try {
        writeJsonAtomicSync(coreCatalogWatermarkPath(installDir), payload)
      } catch (error) {
        const code = typeof (error as NodeJS.ErrnoException)?.code === 'string'
          ? (error as NodeJS.ErrnoException).code
          : ''
        if (!(options.allowReadOnlyInstallDir && (code === 'EACCES' || code === 'EPERM' || code === 'EROFS' || code === 'ENOENT'))) {
          throw error
        }
      }
    }
    outcome.afterWatermarkWrite?.()
    return outcome.result
  }, options.provider)
}

export function writeInstallCatalogWatermarkSync(
  installDir: string,
  source: OnlineUpdateSource,
  update: {
    latestV1?: SignedUpdateCatalog | null
    latestV2?: SignedUpdateCatalog | null
    applicationHigh?: SignedUpdateCatalog | null
  },
  provider?: CoreLockProvider,
): WriteInstallCatalogWatermarkResult {
  try {
    const watermark = withInstallMutex(installDir, () => {
      const existing = readInstallCatalogWatermarkSync(installDir, source)
      const payload = mergeWatermarkUpdate(existing, source, update)
      writeJsonAtomicSync(coreCatalogWatermarkPath(installDir), payload)
      return parseWatermarkPayload(payload, source)
    }, provider)
    return { ok: true, watermark }
  } catch (error) {
    const code = typeof (error as NodeJS.ErrnoException)?.code === 'string'
      ? (error as NodeJS.ErrnoException).code
      : undefined
    return {
      ok: false,
      ...(code ? { code } : {}),
      error: error instanceof Error ? error.message : String(error),
    }
  }
}
