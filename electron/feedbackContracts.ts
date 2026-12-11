import type { AcquisitionDiagnosticReport } from './diagnosticContracts'
import type { DecoderMode, DirectCompositionMode } from './decoderPreferences'
import type { DomesticRouting } from '../server/networkPolicy'
import type { MediaNetworkOptions } from '../server/mediaNetworkOptions'
import type { NetworkPreferenceState } from './networkPreferences'
import type { HardwareAccelerationDisableReason } from './startupGuard'

export const FEEDBACK_GITHUB_REPO = 'Fy1ng/Fy1Sync'
export const FEEDBACK_GITHUB_ISSUE_BASE_URL = `https://github.com/${FEEDBACK_GITHUB_REPO}/issues/new`
export const FEEDBACK_ISSUE_TEMPLATE = 'bug_report.yml'
export const MAX_FEEDBACK_ISSUE_URL_LENGTH = 7500
export const MAX_FEEDBACK_REPORT_CHARS = 65536
export const MAX_FEEDBACK_LOG_BYTES = 64 * 1024
export const MAX_FEEDBACK_LOG_CHARS = 24 * 1024

export interface FeedbackAppInfo {
  version: string | null
  electron: string | null
  node: string | null
  platform: 'win32' | 'darwin' | 'linux' | 'unknown'
  arch: 'x64' | 'arm64' | 'ia32' | 'arm' | 'unknown'
  osRelease: string | null
  packaged: boolean
}

export interface FeedbackDecoderSummary {
  mode: DecoderMode | 'unknown'
  directComposition: DirectCompositionMode | null
  hardwareAccelerationDisabled: boolean
  hardwareAccelerationReason: HardwareAccelerationDisableReason | null
}

/** Strictly enum/boolean network summary; never contains proxy URLs, hosts, ports, or credentials. */
export interface FeedbackNetworkSummary {
  domesticRouting: DomesticRouting | 'unknown'
  mediaRouting: MediaNetworkOptions['routing'] | 'unknown'
  systemProxyType: NetworkPreferenceState['systemProxy']['type'] | 'unknown'
  hasCustomProxy: boolean
  hasPlatformProxy: boolean
}

/** Strictly boolean login summary; never contains nicknames, UIDs, or cookies. */
export interface FeedbackLoginSummary {
  douyu: boolean | null
  bilibili: boolean | null
  huya: boolean | null
  douyin: boolean | null
  youtube: boolean | null
  twitch: boolean | null
}

export interface FeedbackLogSnapshot {
  available: boolean
  text: string
  truncated: boolean
  lineCount: number
}

export interface FeedbackContext {
  schemaVersion: 1
  generatedAt: number
  app: FeedbackAppInfo
  acquisition: AcquisitionDiagnosticReport | null
  decoder: FeedbackDecoderSummary
  network: FeedbackNetworkSummary
  login: FeedbackLoginSummary
  log: FeedbackLogSnapshot
}

export interface OpenFeedbackIssueInput {
  report: string
  version?: string
  os?: string
}

export interface OpenFeedbackIssueResult {
  opened: boolean
  skipped: boolean
  truncated: boolean
  truncationKind?: 'none' | 'log-tail' | 'summary'
}

export interface OpenFeedbackLogFolderResult {
  opened: boolean
  target: 'file' | 'dir'
}
