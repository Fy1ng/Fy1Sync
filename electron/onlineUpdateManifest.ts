import { createPublicKey, verify } from 'node:crypto'
import { isIP } from 'node:net'
import { TextDecoder } from 'node:util'
import { isUpdateVersion } from './updateVersion'
export { isUpdateVersion }
import {
  UPDATE_LIMITS,
  type ApplicationUpdateDownload,
  type ApplicationUpdateEntry,
  type CoreUpdateEntry,
  type CoreUpdateFileDigest,
  type OnlineUpdateCatalog,
  type OnlineUpdateSource,
  type OnlineUpdateSourceId,
} from './onlineUpdateContracts'

const invalid = () => new Error('在线更新来源，签名或内容无效')
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const exact = (value: Record<string, unknown>, keys: readonly string[]) => Object.keys(value).length === keys.length && Object.keys(value).every(key => keys.includes(key))
const positive = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0
const hash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const sourceId = (value: unknown): value is OnlineUpdateSourceId => value === 'github' || value === 'gitcode'

export function updateBase64(raw: unknown, maximum: number): Buffer {
  if (typeof raw !== 'string' || raw.length > Math.ceil(maximum / 3) * 4 || raw.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(raw)) throw invalid()
  const bytes = Buffer.from(raw, 'base64')
  if (bytes.length > maximum || bytes.toString('base64') !== raw) throw invalid()
  return bytes
}

/** URL syntax is checked here; the downloader also rejects non-public DNS answers. */
export function secureUpdateUrl(raw: unknown, query = false): URL {
  if (typeof raw !== 'string' || raw.length > (query ? 8192 : 2048) || /[\x00-\x20\x7f\\]/.test(raw)) throw invalid()
  let url: URL
  try { url = new URL(raw) } catch { throw invalid() }
  const host = url.hostname
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash || (!query && url.search)
    || !host.includes('.') || host.endsWith('.') || host.length > 253 || isIP(host.replace(/^\[|\]$/g, '')) !== 0
    || host.split('.').some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
    || /(?:^|\.)(?:localhost|local|internal|home|lan|test|invalid)$/.test(host)) throw invalid()
  return url
}

export function parseOnlineUpdateSource(raw: unknown): OnlineUpdateSource | null {
  if (raw === null || raw === undefined) return null
  if (!object(raw) || !exact(raw, ['mirrors', 'publicKey']) || !Array.isArray(raw.mirrors) || raw.mirrors.length < 1 || raw.mirrors.length > 2) throw invalid()
  const seen = new Set<OnlineUpdateSourceId>()
  const mirrors = raw.mirrors.map(value => {
    if (!object(value) || !exact(value, ['id', 'manifestUrl']) || !sourceId(value.id) || seen.has(value.id)) throw invalid()
    seen.add(value.id)
    return { id: value.id, manifestUrl: secureUpdateUrl(value.manifestUrl).href }
  })
  const key = updateBase64(raw.publicKey, 44)
  if (key.length !== 44) throw invalid()
  try {
    const parsed = createPublicKey({ key, type: 'spki', format: 'der' })
    if (parsed.asymmetricKeyType !== 'ed25519' || !Buffer.from(parsed.export({ type: 'spki', format: 'der' })).equals(key)) throw invalid()
  } catch { throw invalid() }
  return { mirrors, publicKey: key.toString('base64') }
}

function notes(value: unknown): string {
  if (typeof value !== 'string' || value.length > 8192 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(value)) throw invalid()
  return value
}

function parseDownloads(raw: unknown): Partial<Record<OnlineUpdateSourceId, ApplicationUpdateDownload>> {
  if (!object(raw) || Object.keys(raw).length < 1 || Object.keys(raw).length > 2 || !Object.keys(raw).every(sourceId)) throw invalid()
  const downloads: Partial<Record<OnlineUpdateSourceId, ApplicationUpdateDownload>> = {}
  for (const [id, value] of Object.entries(raw)) {
    if (!object(value) || !exact(value, ['url', 'redirectOrigins']) || !Array.isArray(value.redirectOrigins) || value.redirectOrigins.length > 4) throw invalid()
    const url = secureUpdateUrl(value.url, true)
    const origins = value.redirectOrigins.map(origin => {
      const parsed = secureUpdateUrl(origin)
      if (parsed.pathname !== '/' || parsed.origin !== origin) throw invalid()
      return parsed.origin
    })
    if (new Set(origins).size !== origins.length) throw invalid()
    downloads[id as OnlineUpdateSourceId] = { url: url.href, redirectOrigins: origins }
  }
  return downloads
}

function application(raw: unknown): ApplicationUpdateEntry {
  if (!object(raw) || !exact(raw, ['version', 'platform', 'arch', 'sha256', 'bytes', 'notes', 'downloads']) || !isUpdateVersion(raw.version)
    || raw.platform !== 'win32' || raw.arch !== 'x64' || !hash(raw.sha256) || !positive(raw.bytes) || raw.bytes > UPDATE_LIMITS.installerBytes) throw invalid()
  const downloads = parseDownloads(raw.downloads)
  return { version: raw.version, platform: 'win32', arch: 'x64', sha256: raw.sha256, bytes: raw.bytes, notes: notes(raw.notes), downloads }
}

function coreFileDigest(raw: unknown, maxBytes: number): CoreUpdateFileDigest {
  if (!object(raw) || !exact(raw, ['sha256', 'bytes']) || !hash(raw.sha256) || !positive(raw.bytes) || raw.bytes > maxBytes) throw invalid()
  return { sha256: raw.sha256, bytes: raw.bytes }
}

function coreEntry(raw: unknown, appEntry: ApplicationUpdateEntry | null): CoreUpdateEntry {
  if (!appEntry) throw invalid()
  if (!object(raw) || !exact(raw, ['version', 'platform', 'arch', 'runtimeFingerprint', 'sha256', 'bytes', 'asar', 'networkRuntime', 'downloads'])
    || !isUpdateVersion(raw.version) || raw.version !== appEntry.version
    || raw.platform !== 'win32' || raw.arch !== 'x64'
    || !hash(raw.runtimeFingerprint)
    || !hash(raw.sha256) || !positive(raw.bytes) || raw.bytes > UPDATE_LIMITS.coreArchiveBytes) throw invalid()
  const asar = coreFileDigest(raw.asar, UPDATE_LIMITS.coreAsarBytes)
  const networkRuntime = coreFileDigest(raw.networkRuntime, UPDATE_LIMITS.coreNetworkRuntimeBytes)
  const downloads = parseDownloads(raw.downloads)
  for (const id of Object.keys(downloads) as OnlineUpdateSourceId[]) {
    if (!appEntry.downloads[id]) throw invalid()
  }
  return {
    version: raw.version,
    platform: 'win32',
    arch: 'x64',
    runtimeFingerprint: raw.runtimeFingerprint,
    sha256: raw.sha256,
    bytes: raw.bytes,
    asar,
    networkRuntime,
    downloads,
  }
}

function decodeSignedPayload(raw: unknown, source: OnlineUpdateSource): Record<string, unknown> {
  const configured = parseOnlineUpdateSource(source)!
  if (!object(raw) || !exact(raw, ['payload', 'signature'])) throw invalid()
  if (Buffer.byteLength(JSON.stringify(raw)) > UPDATE_LIMITS.catalogBytes) throw invalid()
  const payload = updateBase64(raw.payload, UPDATE_LIMITS.catalogBytes), signature = updateBase64(raw.signature, 64)
  if (signature.length !== 64 || !verify(null, payload, createPublicKey({ key: Buffer.from(configured.publicKey, 'base64'), type: 'spki', format: 'der' }), signature)) throw invalid()
  let catalog: unknown
  try { catalog = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payload)) as unknown } catch { throw invalid() }
  if (!object(catalog) || catalog.kind !== 'fy1sync-update-catalog' || !positive(catalog.revision)) throw invalid()
  return catalog
}

/** Verifies strictly a `schemaVersion: 1` manifest envelope (compatible with `<= v0.9.0` clients). */
export function verifyOnlineUpdateCatalogV1(raw: unknown, source: OnlineUpdateSource): OnlineUpdateCatalog {
  const catalog = decodeSignedPayload(raw, source)
  if (!exact(catalog, ['kind', 'schemaVersion', 'revision', 'frontend', 'application'])
    || catalog.schemaVersion !== 1
    || (catalog.frontend !== null && !object(catalog.frontend))) throw invalid()
  // Legacy signed `frontend` entries are treated as opaque and never read or executed.
  return {
    kind: 'fy1sync-update-catalog',
    schemaVersion: 1,
    revision: catalog.revision as number,
    hasLegacyFrontend: catalog.frontend !== null,
    application: catalog.application === null ? null : application(catalog.application),
    core: null,
  }
}

/** Verifies strictly a `schemaVersion: 2` manifest envelope (full application + optional incremental core). */
export function verifyOnlineUpdateCatalogV2(raw: unknown, source: OnlineUpdateSource): OnlineUpdateCatalog {
  const catalog = decodeSignedPayload(raw, source)
  if (!exact(catalog, ['kind', 'schemaVersion', 'revision', 'application', 'core'])
    || catalog.schemaVersion !== 2) throw invalid()
  const appEntry = catalog.application === null ? null : application(catalog.application)
  const core = catalog.core === null ? null : coreEntry(catalog.core, appEntry)
  return {
    kind: 'fy1sync-update-catalog',
    schemaVersion: 2,
    revision: catalog.revision as number,
    hasLegacyFrontend: false,
    application: appEntry,
    core,
  }
}

/** Verify the original payload (v1 or v2), not JSON that was parsed and serialized again. */
export function verifyOnlineUpdateCatalog(raw: unknown, source: OnlineUpdateSource): OnlineUpdateCatalog {
  const catalog = decodeSignedPayload(raw, source)
  if (catalog.schemaVersion === 1) return verifyOnlineUpdateCatalogV1(raw, source)
  if (catalog.schemaVersion === 2) return verifyOnlineUpdateCatalogV2(raw, source)
  throw invalid()
}
