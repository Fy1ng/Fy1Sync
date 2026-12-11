import type { OnlineUpdateCatalog, OnlineUpdateSource, SignedUpdateCatalog } from '../electron/onlineUpdateContracts'
import type { RuntimeFingerprintInput } from '../electron/coreUpdateContainer'

export interface OnlineUpdateReleaseValidators {
  parseOnlineUpdateSource(raw: unknown): OnlineUpdateSource | null
  verifyOnlineUpdateCatalog(raw: unknown, source: OnlineUpdateSource): OnlineUpdateCatalog
  verifyOnlineUpdateCatalogV1?(raw: unknown, source: OnlineUpdateSource): OnlineUpdateCatalog
  verifyOnlineUpdateCatalogV2?(raw: unknown, source: OnlineUpdateSource): OnlineUpdateCatalog
  compareAppVersions(left: string, right: string): -1 | 0 | 1
  computeRuntimeFingerprint?(input: RuntimeFingerprintInput): string
}
export interface OnlineUpdateReleaseOptions {
  destination: string
  privateKeyPath: string
  sourcePath: string
  catalogRevision: number
  applicationDescriptorPath?: string
  installerPath?: string
  coreDescriptorPath?: string
  coreArchivePath?: string
  expectedCoreDigest?: {
    sha256: string
    bytes: number
    asar: { sha256: string; bytes: number }
    networkRuntime: { sha256: string; bytes: number }
  }
  emitV2?: boolean
  /** Inherit both this signed manifest and its directory's immutable signed history. */
  previousManifest?: string
  /** Import immutable signed history from an existing branch directory even when both manifests are absent. */
  previousHistoryDir?: string
  dropApplication?: boolean
  dropCore?: boolean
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
  previousManifestV2: string | undefined
  existingCatalogV2: OnlineUpdateCatalog | null
  existingEnvelopeV2: SignedUpdateCatalog | null
  hasV2Manifest: boolean
  maxV1Revision: number
  maxV2Revision: number
  maxRevision: number
}
export const MANIFEST_FILENAMES: readonly string[]
export const MANIFEST_V2_FILENAME: string
export const MAX_METADATA_BYTES: number
export const MAX_HISTORY_ENTRIES: number
export const MAX_HISTORY_BYTES: number
export function loadOnlineUpdateValidators(workDir?: string): Promise<OnlineUpdateReleaseValidators>
export function generateOnlineUpdateKeys(directory: string): Promise<{ privatePath: string; publicPath: string; publicKey: string }>
export function loadVerifiedBranchHistory(branchDir: string, validators: OnlineUpdateReleaseValidators, source: OnlineUpdateSource, maxHistoryBytes?: number): Promise<VerifiedBranchHistory>
export function prepareOnlineUpdateRelease(options: OnlineUpdateReleaseOptions): Promise<{
  catalog: OnlineUpdateCatalog
  catalogV2: OnlineUpdateCatalog | null
  source: OnlineUpdateSource
  destination: string
  manifestPath: string
  manifestV2Path: string | null
}>
export const help: string
export function runOnlineUpdateRelease(argv: string[]): Promise<void>
