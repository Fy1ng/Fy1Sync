import os from 'node:os'
import { FeatureApiError, type FeatureHandlers } from '../server/featureApi'
import type { FeatureCallContext } from './featureContracts'
import type { AcquisitionDiagnosticsService } from './diagnosticContracts'
import type { DecoderPreferenceState } from './decoderPreferences'
import type { LoginStatus } from './login'
import { activePlatformProxyUrl } from '../server/mediaNetworkOptions'
import type { NetworkPreferenceState } from './networkPreferences'
import type { HardwareAccelerationState } from './startupGuard'
import {
  FEEDBACK_GITHUB_ISSUE_BASE_URL,
  MAX_FEEDBACK_ISSUE_URL_LENGTH,
  MAX_FEEDBACK_REPORT_CHARS,
  type FeedbackAppInfo,
  type FeedbackContext,
  type FeedbackDecoderSummary,
  type FeedbackLoginSummary,
  type FeedbackNetworkSummary,
  type OpenFeedbackIssueResult,
  type OpenFeedbackLogFolderResult,
} from './feedbackContracts'
import { currentFeedbackIdentity, readSafeStartupLogs, resolveSafeLogLocation } from './feedbackLogReader'
import { buildGitHubFeedbackUrl, scrubFeedbackText, type FeedbackIdentity } from '../src/app/feedbackReport'

export interface FeedbackHandlerOptions {
  isPrimary: (senderId: number | undefined) => boolean
  app: Omit<FeedbackAppInfo, 'osRelease'> & { osRelease?: string | null }
  userDataDir: string
  diagnostics?: Pick<AcquisitionDiagnosticsService, 'report'>
  decoderPreferences?: () => DecoderPreferenceState | Promise<DecoderPreferenceState>
  hardwareAcceleration?: () => HardwareAccelerationState | Promise<HardwareAccelerationState>
  networkPreferences?: () => Promise<NetworkPreferenceState>
  loginStatus?: () => Promise<LoginStatus>
  openExternal: (url: string) => Promise<void>
  skipExternal?: boolean
  showItemInFolder: (target: string) => void
  openPath: (target: string) => Promise<string>
  identity?: () => FeedbackIdentity
  now?: () => number
}

const invalid = (): never => { throw new FeatureApiError('invalid-arguments') }

function noArgs(value: unknown): void {
  if (value !== undefined) invalid()
}

function readIssueArgs(raw: unknown): { report: string; version?: string; os?: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return invalid()
  const keys = Reflect.ownKeys(raw)
  if (keys.length === 0 || keys.length > 3) return invalid()
  for (const key of keys) {
    if (key !== 'report' && key !== 'version' && key !== 'os') return invalid()
  }
  const reportDesc = Object.getOwnPropertyDescriptor(raw, 'report')
  if (!reportDesc || !('value' in reportDesc) || typeof reportDesc.value !== 'string') return invalid()
  const report = reportDesc.value
  if (!report.trim() || report.length > MAX_FEEDBACK_REPORT_CHARS) return invalid()

  let version: string | undefined
  if (Object.hasOwn(raw, 'version')) {
    const desc = Object.getOwnPropertyDescriptor(raw, 'version')
    if (!desc || !('value' in desc)) return invalid()
    if (desc.value !== undefined) {
      if (typeof desc.value !== 'string' || desc.value.length > 64) return invalid()
      version = desc.value
    }
  }
  let osLabel: string | undefined
  if (Object.hasOwn(raw, 'os')) {
    const desc = Object.getOwnPropertyDescriptor(raw, 'os')
    if (!desc || !('value' in desc)) return invalid()
    if (desc.value !== undefined) {
      if (typeof desc.value !== 'string' || desc.value.length > 96) return invalid()
      osLabel = desc.value
    }
  }
  return { report, ...(version !== undefined ? { version } : {}), ...(osLabel !== undefined ? { os: osLabel } : {}) }
}

function safeOsRelease(override?: string | null): string | null {
  if (override !== undefined) return override
  try {
    const rel = os.release()
    return typeof rel === 'string' && rel.trim() ? rel.trim().slice(0, 48) : null
  } catch {
    return null
  }
}

function toDecoderSummary(
  decoder: DecoderPreferenceState | undefined,
  hw: HardwareAccelerationState | undefined,
): FeedbackDecoderSummary {
  const effectiveMode = decoder?.effectiveMode ?? decoder?.mode
  const effectiveDc = decoder?.effectiveDirectComposition ?? decoder?.directComposition
  const hwDisabled = hw ? (!hw.enabled || hw.safeModeActive) : false
  return {
    mode: effectiveMode === 'auto' || effectiveMode === 'software' ? effectiveMode : 'unknown',
    directComposition: effectiveDc === 'auto' || effectiveDc === 'disabled' ? effectiveDc : null,
    hardwareAccelerationDisabled: hwDisabled,
    hardwareAccelerationReason: hwDisabled ? (hw?.reason ?? null) : null,
  }
}

function toNetworkSummary(network: NetworkPreferenceState | undefined): FeedbackNetworkSummary {
  if (!network) {
    return {
      domesticRouting: 'unknown',
      mediaRouting: 'unknown',
      systemProxyType: 'unknown',
      hasCustomProxy: false,
      hasPlatformProxy: false,
    }
  }
  const mediaRouting = network.media?.routing
  const systemProxyType = network.systemProxy?.type
  return {
    domesticRouting: network.domesticRouting === 'direct' || network.domesticRouting === 'system'
      ? network.domesticRouting : 'unknown',
    mediaRouting: mediaRouting === 'platform' || mediaRouting === 'system' || mediaRouting === 'direct' || mediaRouting === 'custom'
      ? mediaRouting : 'unknown',
    systemProxyType: systemProxyType === 'direct' || systemProxyType === 'HTTP' || systemProxyType === 'SOCKS' || systemProxyType === 'PAC'
      ? systemProxyType : 'unknown',
    hasCustomProxy: Boolean(network.media?.proxyUrl),
    hasPlatformProxy: Boolean(
      activePlatformProxyUrl(network.media, 'youtube')
      || activePlatformProxyUrl(network.media, 'twitch'),
    ),
  }
}

function toLoginSummary(login: LoginStatus | undefined): FeedbackLoginSummary {
  const flag = (value: unknown): boolean | null => typeof value === 'boolean' ? value : null
  return {
    douyu: flag(login?.douyu?.loggedIn),
    bilibili: flag(login?.bilibili?.loggedIn),
    huya: flag(login?.huya?.loggedIn),
    douyin: flag(login?.douyin?.loggedIn),
    youtube: flag(login?.youtube?.loggedIn),
    twitch: flag(login?.twitch?.loggedIn),
  }
}

function assertAllowedGitHubIssueUrl(raw: string): string {
  if (raw.length > MAX_FEEDBACK_ISSUE_URL_LENGTH) {
    throw new FeatureApiError('invalid-arguments')
  }
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new FeatureApiError('invalid-arguments')
  }
  const expected = new URL(FEEDBACK_GITHUB_ISSUE_BASE_URL)
  if (
    parsed.protocol !== expected.protocol
    || parsed.hostname !== expected.hostname
    || parsed.port !== expected.port
    || parsed.pathname !== expected.pathname
    || parsed.username !== ''
    || parsed.password !== ''
  ) {
    throw new FeatureApiError('forbidden')
  }
  return parsed.href
}

/**
 * Feedback context collection, safe log reveal, and curated GitHub issue handoff.
 * Scoped strictly to primary application windows (`player` / `start`).
 */
export function createFeedbackHandlers(options: FeedbackHandlerOptions): FeatureHandlers {
  const now = options.now ?? Date.now
  const getIdentity = () => options.identity ? options.identity() : currentFeedbackIdentity(options.userDataDir)
  const primary = (context: FeatureCallContext) => {
    if (!options.isPrimary(context.senderId)) throw new FeatureApiError('forbidden')
  }

  return {
    getFeedbackContext: async (args, context): Promise<FeedbackContext> => {
      primary(context)
      noArgs(args)
      const identity = getIdentity()
      const [acquisitionRes, decoderRes, hwRes, networkRes, loginRes, logRes] = await Promise.allSettled([
        options.diagnostics ? options.diagnostics.report() : Promise.resolve(null),
        options.decoderPreferences ? Promise.resolve(options.decoderPreferences()) : Promise.resolve(undefined),
        options.hardwareAcceleration ? Promise.resolve(options.hardwareAcceleration()) : Promise.resolve(undefined),
        options.networkPreferences ? options.networkPreferences() : Promise.resolve(undefined),
        options.loginStatus ? options.loginStatus() : Promise.resolve(undefined),
        readSafeStartupLogs(options.userDataDir, { identity }),
      ])

      return {
        schemaVersion: 1,
        generatedAt: now(),
        app: {
          version: options.app.version,
          electron: options.app.electron,
          node: options.app.node,
          platform: options.app.platform,
          arch: options.app.arch,
          osRelease: safeOsRelease(options.app.osRelease),
          packaged: options.app.packaged,
        },
        acquisition: acquisitionRes.status === 'fulfilled' ? acquisitionRes.value : null,
        decoder: toDecoderSummary(
          decoderRes.status === 'fulfilled' ? decoderRes.value : undefined,
          hwRes.status === 'fulfilled' ? hwRes.value : undefined,
        ),
        network: toNetworkSummary(networkRes.status === 'fulfilled' ? networkRes.value : undefined),
        login: toLoginSummary(loginRes.status === 'fulfilled' ? loginRes.value : undefined),
        log: logRes.status === 'fulfilled'
          ? logRes.value
          : { available: false, text: '', truncated: false, lineCount: 0 },
      }
    },

    openFeedbackIssue: async (args, context): Promise<OpenFeedbackIssueResult> => {
      primary(context)
      const input = readIssueArgs(args)
      const identity = getIdentity()
      // Defense-in-depth second scrub at the external handoff boundary.
      const scrubbedReport = scrubFeedbackText(input.report, identity)
      const { url, truncated, truncationKind } = buildGitHubFeedbackUrl({
        report: scrubbedReport,
        version: input.version,
        os: input.os,
      })
      const verifiedUrl = assertAllowedGitHubIssueUrl(url)
      if (options.skipExternal) {
        return { opened: false, skipped: true, truncated, truncationKind }
      }
      await options.openExternal(verifiedUrl)
      return { opened: true, skipped: false, truncated, truncationKind }
    },

    openFeedbackLogFolder: async (args, context): Promise<OpenFeedbackLogFolderResult> => {
      primary(context)
      noArgs(args)
      const target = await resolveSafeLogLocation(options.userDataDir)
      if (!target) {
        throw new FeatureApiError('not-available')
      }
      if (target.kind === 'file') {
        options.showItemInFolder(target.path)
        return { opened: true, target: 'file' }
      }
      const openError = await options.openPath(target.path)
      if (openError) {
        throw new FeatureApiError('not-available')
      }
      return { opened: true, target: 'dir' }
    },
  }
}
