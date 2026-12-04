/** Executable updates have a separate signing key from data-only style packs. */
export type OnlineUpdateSourceId = 'github' | 'gitcode'
export type OnlineUpdateKind = 'application'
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
export interface OnlineUpdateCatalog {
  kind: 'fy1sync-update-catalog'
  schemaVersion: 1
  revision: number
  /** In-memory flag set only when a signed legacy catalog carried a non-null `frontend` object. */
  hasLegacyFrontend: boolean
  application: ApplicationUpdateEntry | null
}

export interface OnlineUpdateItemState {
  phase: 'unavailable' | 'current' | 'available' | 'incompatible' | 'downloading' | 'ready' | 'error'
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
} as const
