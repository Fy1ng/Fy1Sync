import type { OnlineUpdateCatalog, OnlineUpdateSource, SignedUpdateCatalog } from '../electron/onlineUpdateContracts'

export interface OnlineUpdateReleaseValidators {
  parseOnlineUpdateSource(raw: unknown): OnlineUpdateSource | null
  verifyOnlineUpdateCatalog(raw: unknown, source: OnlineUpdateSource): OnlineUpdateCatalog
  compareAppVersions(left: string, right: string): -1 | 0 | 1
}
export interface OnlineUpdateReleaseOptions {
  destination: string
  privateKeyPath: string
  sourcePath: string
  catalogRevision: number
  applicationDescriptorPath?: string
  installerPath?: string
  /** Inherit both this signed manifest and its directory's immutable signed history. */
  previousManifest?: string
  /** Import immutable signed history from an existing branch directory even when both manifests are absent. */
  previousHistoryDir?: string
  dropApplication?: boolean
  workDir?: string
  validators?: OnlineUpdateReleaseValidators
  /** Optional override for unit testing history size caps without allocating 64 MiB. */
  maxHistoryBytes?: number
}
export interface VerifiedBranchHistory {
  previousManifest: string | undefined
  existingCatalog: OnlineUpdateCatalog | null
  existingEnvelope: SignedUpdateCatalog | null
  presentManifestNames: string[]
  maxRevision: number
}
export const MANIFEST_FILENAMES: readonly string[]
export const MAX_METADATA_BYTES: number
export const MAX_HISTORY_ENTRIES: number
export const MAX_HISTORY_BYTES: number
export function loadOnlineUpdateValidators(workDir?: string): Promise<OnlineUpdateReleaseValidators>
export function generateOnlineUpdateKeys(directory: string): Promise<{ privatePath: string; publicPath: string; publicKey: string }>
export function loadVerifiedBranchHistory(branchDir: string, validators: OnlineUpdateReleaseValidators, source: OnlineUpdateSource, maxHistoryBytes?: number): Promise<VerifiedBranchHistory>
export function prepareOnlineUpdateRelease(options: OnlineUpdateReleaseOptions): Promise<{
  catalog: OnlineUpdateCatalog
  source: OnlineUpdateSource
  destination: string
  manifestPath: string
}>
export const help: string
export function runOnlineUpdateRelease(argv: string[]): Promise<void>
