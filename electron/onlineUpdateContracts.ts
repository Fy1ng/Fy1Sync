/** Executable updates have a separate signing key from data-only style packs. */
export type OnlineUpdateSourceId = 'github' | 'gitcode'
export type OnlineUpdateKind = 'application'
export type OnlineUpdateMode = 'core' | 'full'

export interface OnlineUpdateSource {
  mirrors: Array<{ id: OnlineUpdateSourceId; manifestUrl: string }>
  publicKey: string
}

export interface SignedUpdateCatalog { payload: string; signature: string }

export interface ApplicationUpdateDownload {
  url: string
  /** Exact HTTPS origins the signed publisher permits for download redirects. */
  redirectOrigins: string[]
}

export interface ApplicationUpdateEntry {
  version: string
  platform: 'win32'
  arch: 'x64'
  sha256: string
  bytes: number
  notes: string
  downloads: Partial<Record<OnlineUpdateSourceId, ApplicationUpdateDownload>>
}

export interface CoreUpdateFileDigest {
  sha256: string
  bytes: number
}

export interface CoreUpdateEntry {
  version: string
  platform: 'win32'
  arch: 'x64'
  /** Lowercase 64-hex SHA-256 binding external runtime & native resources outside the two swapped files. */
  runtimeFingerprint: string
  /** SHA-256 and exact byte length of the FY1CORE1 binary container (`Fy1Sync-<version>-win-x64-core.bin`). */
  sha256: string
  bytes: number
  /** Exact uncompressed SHA-256 and byte length of `app.asar`. */
  asar: CoreUpdateFileDigest
  /** Exact uncompressed SHA-256 and byte length of `network-runtime.cjs`. */
  networkRuntime: CoreUpdateFileDigest
  downloads: Partial<Record<OnlineUpdateSourceId, ApplicationUpdateDownload>>
}

export interface OnlineUpdateCatalog {
  kind: 'fy1sync-update-catalog'
  schemaVersion: 1 | 2
  revision: number
  /** In-memory flag set only when a signed legacy v1 catalog carried a non-null `frontend` object. */
  hasLegacyFrontend: boolean
  application: ApplicationUpdateEntry | null
  core: CoreUpdateEntry | null
}

export interface OnlineUpdateItemState {
  phase: 'unavailable' | 'current' | 'available' | 'incompatible' | 'downloading' | 'ready' | 'error'
  /** Active delivery mode selected for this version (`core` incremental A/B slot vs `full` NSIS installer). */
  mode: OnlineUpdateMode
  /** Non-null explanation when an update fell back from incremental core to full NSIS installer. */
  fallbackReason: string | null
  version: string | null
  notes: string | null
  downloadedBytes: number
  totalBytes: number | null
  message: string
}

export interface OnlineUpdateState {
  errorDetail?: import('../src/core/errorDetails').ErrorDetails
  phase: 'unconfigured' | 'idle' | 'checking' | 'error'
  source: OnlineUpdateSourceId
  availableSources: OnlineUpdateSourceId[]
  currentAppVersion: string
  checkedAt: number | null
  application: OnlineUpdateItemState
  message: string
}

export const UPDATE_LIMITS = {
  catalogBytes: 256 * 1024,
  installerBytes: 1024 * 1024 * 1024,
  coreArchiveBytes: 64 * 1024 * 1024,
  coreAsarBytes: 64 * 1024 * 1024,
  coreNetworkRuntimeBytes: 16 * 1024 * 1024,
} as const
