import { systemProxyMode } from './systemProxy'
import { DEBUG_BUILD } from '../src/core/buildMode'
import { isPlatformProxyEnabled } from '../server/mediaNetworkOptions'
import { NetworkPolicy, installNetworkPolicy } from '../server/networkPolicy'
import { createDirectIpv4Controller, runWithDirectIpv4Fallback } from '../server/directIpv4Probe'
import { createSystemCaController, installNodeSystemCaCertificates } from '../server/systemCa'
import { NetworkPreferences } from './networkPreferences'
import { installExternalNavigation } from './externalNavigation'
import { createPopoutBoundsStore, createSecondaryPopoutController, parsePopoutWindowControlAction, SECONDARY_POPOUT_PATH, type SecondaryPopoutController } from './secondaryPopout'
import { CHAT_POPOUT_PATH, createChatPopoutController, parseChatPopoutWindowControlAction, type ChatPopoutController } from './chatPopout'
import { MediaGateway } from './mediaGateway'
import './networkRuntime'
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, nativeTheme, Notification, powerMonitor, protocol, screen, session, shell, safeStorage, type WebContents } from 'electron'
import { AsyncLocalStorage } from 'node:async_hooks'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { existsSync, mkdirSync, mkdtempSync, rmSync, watchFile, unwatchFile } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { createDouyuRoomResolver } from '../server/platforms/douyuRoom'
import { createDesktopService, createResolverDeps } from '../server/api'
import { resolveHuyaDanmakuRoom } from '../server/platforms/huyaDanmaku'
import { resolveDouyinDanmakuRoom } from '../server/platforms/douyinDanmaku'
import { createNetworkSocket } from '../server/danmaku/networkSocket'
import { resolveConfig } from '../server/config'
import { DanmakuRelay } from '../server/danmaku/relay'
import { MediaRegistry } from '../server/mediaProxy'
import { serveStatic, missingClientResponse } from '../server/static'
import { APP_URL, CONTENT_SECURITY_POLICY, PLAYER_URL, START_URL, allowsAppPermission, isAppDocument, isAppOrigin } from './security'
import { installIpcHandlers, type IpcWindowRole } from './ipc'
import { formatWindowTitle, getWindowState, resolveWindowMode, resolveWindowTitleTag, setWindowTitleTag, subscribeWindowState } from './windowControls'
import { applicationMenu, mainWindowChrome } from './applicationMenu'
import { installContextMenu } from './contextMenu'
import { LocalLoginCard } from './loginCardView'
import { ApplicationLifecycle, ProcessExitCoordinator, createRestartApplicationHandler, createStartupFailureReporter } from './applicationLifecycle'
import { createWorkspaceHandlers, stopPlayerConnections, WindowWorkspace, type ManagedWindowPort } from './windowWorkspace'
import { BufferManager } from './bufferManager'
import { pullAdaptive, AdaptivePullError } from './adaptivePuller'
import { ChromeLoginDriver, LoginManager, resolveLoginBrowserProxy, type LoginPlatform } from './login'
import { detectDefaultBrowser, toLoginBrowserKind } from './defaultBrowser'
import { YouTubeCookieRotator } from './youtubeCookieRotator'
import { DouyinEmbeddedLoginFixtures } from './douyinEmbeddedLoginFixtures'
import { CookieStore } from './cookies'
import { EmbeddedLoginController } from './embeddedLogin'
import { installEmbeddedLoginIpc } from './embeddedLoginIpc'
import { installLoginCardIpc } from './loginCardIpc'
import { EmbeddedLoginFixtures } from './embeddedLoginFixtures'
import { BrowserLoginImport } from './browserLoginImport'
import { BrowserImportError } from './browserImportError'
import { browserCookieReader } from './browserCookieReader'
import { browserIdentityVerifier } from './browserImportIdentity'
import { installBrowserImportIpc } from './browserImportIpc'
import { BrowserImportFixtures } from './browserImportFixtures'
import { safeFetch } from '../server/safeFetch'
import type { EmbeddedLoginPlatform } from './embeddedLoginContracts'
import { Acquisition } from './acquisition'
import { cleanupStaleYtDlpConfigs, YtDlpRunner, type YtDlpDiagnostic } from './ytdlp'
import { AcquisitionDiagnostics } from './acquisitionDiagnostics'
import { locateTool, type ToolSettings } from './toolLocator'
import { DecoderPreferences } from './decoderPreferences'
import { applyWindowsPresentationSwitches, WINDOWS_DISABLE_DIRECT_COMPOSITION_SWITCH } from './windowsPresentation'
import { createOfficialToolTransport, ManagedYtdlp } from './toolUpdater'
import { ytdlpReleaseAsset } from './toolPlatform'
import { DesktopTools } from './toolsService'
import toolsLock from '../packaging/tools-lock.json'
import { containedPath, migrateLegacyCookieDirectory, privateDirectory } from './privateStorage'
import { createHash } from 'node:crypto'
import { DouyuAccountError, DouyuAccountManager, type AccountStorage as DouyuAccountStorage } from './douyuAccounts'
import { DouyuTaskManager } from './douyuTasks'
import { PrivateJsonStore } from './privateJsonStore'
import { DouyuActions } from '../server/douyu/actions'
import { DouyuMessageSender, NativeMessageSocket } from '../server/douyu/messageSender'
import { DouyinMessageSender } from '../server/douyin/messageSender'
import { BilibiliMessageSender } from '../server/bilibili/messageSender'
import { createHuyaMainWiring, installMainTestHook, resolveIsolatedUserDataDir } from './huyaMainWiring'
import type { HuyaSendFixtureScenario } from './huyaMessageFixtures'
import { douyinBrowserUserAgent } from '../server/douyin/httpContext'
import { DouyinSigningStore } from './douyinSigningStore'
import { DouyinHttpLogin } from '../server/douyin/httpLogin'
import { DouyinHttpLoginFixtures } from './douyinHttpLoginFixtures'
import { DouyinMessageFixtures, type DouyinSendFixtureScenario } from './douyinMessageFixtures'
import { BilibiliMessageFixtures, type BilibiliSendFixtureScenario } from './bilibiliMessageFixtures'
import { DouyuGatewayCoordinator } from '../server/douyu/gatewayCoordinator'
import { DouyuLotteryReader } from '../server/douyu/douyuLottery'
import { registerPlatformRoomFeatures } from './platformRoomFeatures'
import { bilibiliEmoteResponse } from './bilibiliEmoteRoute'
import { GiftIconProxy } from './giftIconRoute'
import { readBilibiliRoomIdentity } from '../server/platforms/bilibiliWeb'
import { readHuyaOnTvPanel } from '../server/platforms/huyaOnTv'
import type { DouyuGiftCatalog } from '../server/douyu/catalogReader'
import type { DouyuMessageInput, DouyuRuntimeState, DouyuTaskStorage } from '../server/douyu/types'
import { DouyuPluginBridge } from './plugins/douyuBridge'
import { PluginAuthBridge, type PluginAuthOfflineHandler } from './plugins/authBridge'
import { PluginNetworkBridge, type PluginOfflineNetHandler, type PluginOfflineStreamHandler } from './plugins/networkBridge'
import { PluginSocketBridge, type PluginOfflineSocketHandler } from './plugins/socketBridge'
import { PluginToolsBridge, type PluginOfflineYtDlpHandler } from './plugins/toolsBridge'
import { OFFLINE_LAYER_PRIORITY, PluginOfflineFixtureRouter } from './plugins/offlineFixtureRouter'
import { createSavedRoomOfflineNetHandler } from './plugins/savedRoomOfflineAdapter'
import { PlatformHostRouter, resolveBuiltinPlatformsEnabled } from './plugins/platformHost'
import { PluginManager, PluginManagerError, resolveBundledPluginsDir, type PluginInstallTargetExpectation } from './plugins/pluginManager'
import { createPluginHandlers } from './plugins/pluginHandlers'
import { createRoomMetadataCollector } from '../server/platforms/roomMetadata'
import {
  ensureWindowsFyFileAssociation,
  extractPluginPackagePathsFromArgv,
  normalizePluginPackageInput,
  stripPluginPackageArgs,
} from './plugins/fileAssociation'
import type { PluginPackagePreview } from '../packages/plugin-sdk'
import { isDouyuActivityKind } from '../server/douyu/types'
import { DanmakuFeatures, type DanmakuFeaturesStorage } from './danmakuFeatures'
import { ActivityPreferencesStore, type ActivityPreferences } from './activityPreferences'
import { createBackendRuntime } from './backendRuntime'
import { buildOnboardingBootstrap } from './onboardingBootstrap'
import type {
  FollowingListResult,
  FollowingPlatform,
  FollowingSourceSummary,
  SavedRoomMetadata,
} from './featureContracts'
import { DesktopNotifier } from './desktopNotifications'
import { PLATFORM_LABEL } from '../src/core/mediaSources'
import type { PlatformId } from '../src/core/types'
import { teamLogoResponse } from './teamLogoRoute'
import { parseAppUpdateSource, type AppUpdateSource } from './appUpdateService'
import { FeatureApi, FeatureApiError } from '../server/featureApi'
import { parseOnlineUpdateSource } from './onlineUpdateManifest'
import { cleanupLegacyFrontendUpdates, OnlineUpdateService } from './onlineUpdateService'
import { OnlineUpdateScheduler, PERIODIC_UPDATE_CHECK_INTERVAL_MS } from './onlineUpdateScheduler'
import { createOnlineUpdateHandlers } from './onlineUpdateHandlers'
import { createFeedbackHandlers } from './feedbackHandlers'
import {
  canPerformCoreSlotUpdateSync,
  readCoreSlotStateSync,
  readInstalledRuntimeFingerprintSync,
  reconcileNsisUninstallRegistrySync,
  withInstallMutex,
  type CoreSlotId,
} from './coreSlots'
import type { CoreBootRuntimeBridge } from './coreBootstrap'
import { PeerSyncService } from './peerSyncService'
import { InstallerAuthorizationRevokedError, launchApplicationInstaller, supportsApplicationInstall } from './applicationInstaller'
import { createCrashLogger, type CrashLogger } from './crashLogger'
import {
  attachWebContentsDiagnostics,
  createTestDiagnosticsLogger,
  extractDiagnosticHost,
  NOOP_TEST_DIAGNOSTICS,
  resolveTestDiagnosticsEnabled,
} from './testDiagnostics'
import {
  HardwareAccelerationError,
  StartupGuard,
  buildSafeRestartArgs,
  createHardwareAccelerationService,
  effectiveDecoderPreferenceState,
  isWindowsSandboxInitCrash,
  purgeTransientChromiumCaches,
} from './startupGuard'
import onlineUpdateSource from '../packaging/online-update-source.json'
import appPackage from '../package.json'

const bootstrapGlobals = globalThis as typeof globalThis & {
  __FY1SYNC_SCHEMES_REGISTERED__?: boolean
  __FY1SYNC_SINGLE_INSTANCE_LOCKED__?: boolean
  __FY1SYNC_DISPOSABLE_USER_DATA__?: string | null
  __FY1SYNC_CORE_BOOT__?: CoreBootRuntimeBridge
}
const coreBoot = bootstrapGlobals.__FY1SYNC_CORE_BOOT__

const networkRuntimePath = coreBoot?.networkRuntimePath
  ?? (app.isPackaged
    ? join(process.resourcesPath, 'app.asar.unpacked', 'electron', 'network-runtime.cjs')
    : join(__dirname, 'network-runtime.cjs'))

if (!bootstrapGlobals.__FY1SYNC_SCHEMES_REGISTERED__) {
  protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: {
    standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true,
  } }])
}
for (const stream of [process.stdout, process.stderr]) {
  stream?.on?.('error', (error: NodeJS.ErrnoException) => {
    if (error?.code === 'EPIPE' || error?.code === 'ERR_STREAM_DESTROYED' || error?.code === 'EOF') return
    try { crashLogger.warn('stdio-stream-error', error) } catch { /* Logger not yet initialized. */ }
  })
}
app.setName('Fy1Sync')
const windowTitleTag = resolveWindowTitleTag(process.env, app.isPackaged)
const windowMode = resolveWindowMode(process.env)
const hiddenTestWindows = process.env.STREAM_SYNC_E2E === '1' && process.env.STREAM_SYNC_E2E_VISIBLE !== '1'
if (hiddenTestWindows) {
  for (const name of ['disable-background-timer-throttling', 'disable-renderer-backgrounding', 'disable-backgrounding-occluded-windows']) app.commandLine.appendSwitch(name)
}
let disposableOfflineUserDataDir: string | null = bootstrapGlobals.__FY1SYNC_DISPOSABLE_USER_DATA__ ?? null
if (bootstrapGlobals.__FY1SYNC_SINGLE_INSTANCE_LOCKED__ === undefined) {
  try {
    const isolated = resolveIsolatedUserDataDir(
      process.env,
      app.getPath('userData'),
      {
        disposableRoot: tmpdir(),
        createDisposableDir: root => mkdtempSync(join(root, 'fy1sync-offline-')),
      },
    )
    if (isolated.path) {
      mkdirSync(isolated.path, { recursive: true })
      app.setPath('userData', isolated.path)
      app.setPath('sessionData', isolated.path)
      if (isolated.disposable) disposableOfflineUserDataDir = isolated.path
    }
  } catch {
    app.exit(1)
    process.exit(1)
  }
}
// One app per data directory: two would write the same cookie, account and buffer files with
// nothing to order the writes. Electron keys the lock to userData, so a separate test profile
// still runs alongside the installed app. A second launch brings the first window forward.
const primaryInstance = bootstrapGlobals.__FY1SYNC_SINGLE_INSTANCE_LOCKED__ ?? app.requestSingleInstanceLock()
if (!primaryInstance) app.quit()
// Probe existing userData before boot creates logs, migrates cookies, or initializes stores.
const onboardingBootstrap = primaryInstance
  ? buildOnboardingBootstrap(app.getPath('userData'))
  : { firstLaunchEligible: false }
const noopCrashLogger: CrashLogger = { logDir: '', logFilePath: '', info() {}, warn() {}, error() {} }
const crashLogger: CrashLogger = primaryInstance ? createCrashLogger(app.getPath('userData')) : noopCrashLogger
const legacyFrontendCleanupAbort = new AbortController()
if (primaryInstance) {
  // Migrate legacy `<userData>/cookies/` before Chromium initializes its network sandbox so
  // Windows NTFS never collides with Chromium's case-insensitive `Cookies` database file.
  const migration = migrateLegacyCookieDirectory(app.getPath('userData'))
  if (migration.migrated.length || migration.skipped.length || migration.removedLegacyDir) {
    crashLogger.info('legacy-cookie-dir-migrated', {
      migratedCount: migration.migrated.length,
      skippedCount: migration.skipped.length,
      removedLegacyDir: migration.removedLegacyDir,
    })
  }
  const legacyCleanupTimer = setTimeout(() => {
    void cleanupLegacyFrontendUpdates(app.getPath('userData'), { signal: legacyFrontendCleanupAbort.signal }).then(cleaned => {
      if (cleaned.removedFiles || cleaned.removedDirs || cleaned.skipped || cleaned.budgetExceeded || cleaned.anchorFailed) {
        crashLogger.info('legacy-frontend-updates-cleaned', { ...cleaned })
      }
    }).catch(() => { /* Best-effort cleanup never affects startup. */ })
  }, 0)
  legacyCleanupTimer.unref?.()
}
// Capture CLI software-video override before StartupGuard safe mode appends its own switch.
const forcedSoftwareVideoDecode = app.commandLine.hasSwitch('disable-accelerated-video-decode')
const startupGuard = primaryInstance
  ? new StartupGuard(app.getPath('userData'), {
    forceHardwareAcceleration: app.commandLine.hasSwitch('enable-hardware-acceleration'),
    forceDisableGpu: app.commandLine.hasSwitch('disable-gpu') || process.env.STREAM_SYNC_DISABLE_GPU === '1',
    appVersion: appPackage.version,
  })
  : null
let hardwareAccelerationDisabled = false
if (startupGuard) {
  const bootDecision = startupGuard.beginBoot()
  hardwareAccelerationDisabled = bootDecision.disableHardwareAcceleration
  if (bootDecision.disableHardwareAcceleration) {
    app.disableHardwareAcceleration()
    app.commandLine.appendSwitch('disable-accelerated-video-decode')
  }
  crashLogger.info('boot-begin', {
    version: appPackage.version,
    electron: process.versions.electron,
    platform: process.platform,
    arch: process.arch,
    packaged: app.isPackaged,
    disableHardwareAcceleration: bootDecision.disableHardwareAcceleration,
    disableReason: bootDecision.disableReason,
    hardwareAccelerationProbe: bootDecision.hardwareAccelerationProbe,
    probeTrigger: bootDecision.probeTrigger,
    selfHealed: bootDecision.selfHealed,
    cachesPurged: bootDecision.cachesPurged,
    uncleanBoots: bootDecision.state.uncleanBoots,
    gpuCrashCount: bootDecision.state.gpuCrashCount,
    rendererCrashCount: bootDecision.state.rendererCrashCount,
    coreSlot: coreBoot?.activeSlot ?? null,
    corePhase: coreBoot?.phase ?? null,
    coreRolledBackOnBoot: coreBoot?.rolledBackOnBoot ?? false,
  })
  if (bootDecision.selfHealed) {
    crashLogger.warn('boot-self-healed', undefined, {
      cachesPurged: bootDecision.cachesPurged,
      disableHardwareAcceleration: bootDecision.disableHardwareAcceleration,
      disableReason: bootDecision.disableReason,
    })
  }
}
const shouldBoot = primaryInstance
let decoderPreferences!: DecoderPreferences
if (shouldBoot) {
  app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required')
  const forcedDirectCompositionDisabled = app.commandLine.hasSwitch(WINDOWS_DISABLE_DIRECT_COMPOSITION_SWITCH)
  decoderPreferences = new DecoderPreferences(
    app.getPath('userData'),
    forcedSoftwareVideoDecode,
    undefined,
    forcedDirectCompositionDisabled,
  )
  const decoderState = decoderPreferences.get()
  if (decoderState.effectiveMode === 'software') {
    app.commandLine.appendSwitch('disable-accelerated-video-decode')
  }
  const presentation = applyWindowsPresentationSwitches(app.commandLine, {
    platform: process.platform,
    hardwareAccelerationDisabled,
    directComposition: decoderState.effectiveDirectComposition ?? 'auto',
  })
  if (process.platform === 'win32') {
    crashLogger.info('presentation-configured', {
      decoderMode: decoderState.effectiveMode,
      directComposition: decoderState.effectiveDirectComposition ?? 'auto',
      videoOverlaysDisabled: presentation.videoOverlaysDisabled,
      directCompositionDisabled: presentation.directCompositionDisabled,
      appliedSwitches: presentation.appliedSwitches,
    })
  }
}
let activePrimaryWindow: () => BrowserWindow | null = () => null
let openMenuWindow: (() => Promise<unknown>) | undefined
let beginWorkspaceQuit: (() => void) | undefined
let dispose: (() => Promise<void>) | undefined
const exitCoordinator = new ProcessExitCoordinator()
let cancelHealthyBootTimer: (() => void) | undefined
let bootCrashObserved = false
let quitting = false
let shutdownComplete = false
let relaunchAfterQuit = false
let pendingWillQuitRelaunch = false
let pendingWillQuitRelaunchArgs: string[] | undefined
const initialPluginSafeMode = process.argv.includes('--safe-mode')
const MAX_QUEUED_EXTERNAL_PLUGIN_FILES = 16
const sameFsPath = (a: string, b: string): boolean =>
  process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
const queuedExternalPluginFiles: Array<{ filePath: string; ownerWindowId: number | null }> =
  extractPluginPackagePathsFromArgv(process.argv, { packaged: app.isPackaged })
    .map(filePath => ({ filePath, ownerWindowId: null }))
const relaunchWithPluginFilePaths: string[] = []
const enqueueRelaunchPluginFilePath = (rawPath: string): void => {
  const normalized = normalizePluginPackageInput(rawPath)
  if (!normalized) return
  if (relaunchWithPluginFilePaths.some(existing => sameFsPath(existing, normalized))) return
  if (relaunchWithPluginFilePaths.length >= MAX_QUEUED_EXTERNAL_PLUGIN_FILES) return
  relaunchWithPluginFilePaths.push(normalized)
}
const enqueueExternalPluginFilePath = (
  rawPath: string,
  options: { allowZip?: boolean; ownerWindowId?: number | null } = {},
): 'queued' | 'duplicate' | 'full' | 'invalid' => {
  const normalized = normalizePluginPackageInput(rawPath, { allowZip: options.allowZip })
  if (!normalized) return 'invalid'
  if (queuedExternalPluginFiles.some(existing => sameFsPath(existing.filePath, normalized))) return 'duplicate'
  if (queuedExternalPluginFiles.length >= MAX_QUEUED_EXTERNAL_PLUGIN_FILES) return 'full'
  queuedExternalPluginFiles.push({ filePath: normalized, ownerWindowId: options.ownerWindowId ?? null })
  return 'queued'
}
let handleExternalPluginFile: ((filePath: string) => void) | null = null
let fatalSessionCrash = false
let mainBootCompleted = false
let sandboxInitCrashDetected = false
const lifecycle = new ApplicationLifecycle({
  window: () => activePrimaryWindow(),
  start,
  dispose: () => dispose?.(),
  present: !hiddenTestWindows,
  shutdownTimeoutMs: 5_000,
  onShutdownTimeout: () => crashLogger.warn('shutdown-timeout', undefined, { timeoutMs: 5_000 }),
})
const reportStartupFailure = createStartupFailureReporter({
  e2e: process.env.STREAM_SYNC_E2E === '1',
  logFilePath: crashLogger.logFilePath || undefined,
  sandboxCrashDetected: () => sandboxInitCrashDetected,
  logError: error => {
    fatalSessionCrash = true
    crashLogger.error('startup-failure', error)
  },
  onBeforeReport: error => {
    if (!coreBoot || coreBoot.phase !== 'verifying' || !coreBoot.isVerificationOwner) return false
    const detail = error instanceof Error ? `startup-failure: ${error.message}` : 'startup-failure'
    crashLogger.warn('core-update-startup-rollback', error, { txId: coreBoot.txId, activeSlot: coreBoot.activeSlot })
    return coreBoot.rollbackAndRelaunch(detail.slice(0, 240))
  },
  showErrorBox: (title, content) => dialog.showErrorBox(title, content),
  showRecoveryDialog: ({ title, content }) => {
    if (!app.isReady()) throw new Error('app-not-ready')
    const response = dialog.showMessageBoxSync({
      type: 'error',
      title,
      message: title,
      detail: content,
      buttons: ['清理缓存并以兼容模式重启', '打开日志目录并退出', '退出'],
      defaultId: 0,
      cancelId: 2,
      noLink: true,
    })
    return response === 0 ? 'safe-restart' : response === 1 ? 'open-logs' : 'exit'
  },
  onSafeRestart: () => {
    coreBoot?.markSafeRestartHandoff(app.getPath('userData'))
    const purged = startupGuard?.prepareSafeRestart() ?? []
    crashLogger.warn('manual-safe-restart', undefined, { cachesPurged: purged })
    // Release the lock before relaunch so the new instance can acquire it on Windows.
    app.releaseSingleInstanceLock()
    app.relaunch({ args: buildSafeRestartArgs(process.argv) })
  },
  onOpenLogs: () => {
    if (crashLogger.logFilePath && existsSync(crashLogger.logFilePath)) shell.showItemInFolder(crashLogger.logFilePath)
    else if (crashLogger.logDir) void shell.openPath(crashLogger.logDir)
  },
  exit: code => app.exit(code),
})
const showMainWindow = () => {
  if (!shouldBoot || !app.isReady()) return
  void lifecycle.activate().catch(reportStartupFailure)
}
const showMenuOrMainWindow = () => {
  if (!shouldBoot || !app.isReady()) return
  if (openMenuWindow && activePrimaryWindow()) {
    void openMenuWindow().catch(reportStartupFailure)
    return
  }
  showMainWindow()
}
if (shouldBoot) {
  app.on('open-file', (event, filePath) => {
    const normalized = normalizePluginPackageInput(filePath)
    if (!normalized) return
    event.preventDefault()
    if (quitting) {
      relaunchAfterQuit = true
      enqueueRelaunchPluginFilePath(normalized)
      crashLogger.info('open-file-queued-relaunch')
      return
    }
    if (handleExternalPluginFile) {
      handleExternalPluginFile(normalized)
    } else {
      enqueueExternalPluginFilePath(normalized)
    }
    showMainWindow()
  })
  app.on('second-instance', (_event, argv, workingDirectory) => {
    const packagePaths = Array.isArray(argv)
      ? extractPluginPackagePathsFromArgv(argv, {
        packaged: app.isPackaged,
        cwd: typeof workingDirectory === 'string' && workingDirectory.trim() ? workingDirectory : undefined,
      })
      : []
    if (quitting) {
      relaunchAfterQuit = true
      for (const packagePath of packagePaths) enqueueRelaunchPluginFilePath(packagePath)
      crashLogger.info('second-instance-queued-relaunch')
      return
    }
    if (Array.isArray(argv) && argv.includes('--safe-mode') && !initialPluginSafeMode) {
      for (const packagePath of packagePaths) enqueueRelaunchPluginFilePath(packagePath)
      if (exitCoordinator.commit({ kind: 'relaunch', reason: 'plugin-safe-mode' }, () => app.quit())) {
        crashLogger.warn('second-instance-plugin-safe-mode-relaunch')
        return
      }
    }
    for (const packagePath of packagePaths) {
      if (handleExternalPluginFile) handleExternalPluginFile(packagePath)
      else enqueueExternalPluginFilePath(packagePath)
    }
    showMainWindow()
  })
  app.on('activate', showMainWindow)
  app.on('child-process-gone', (_event, details) => {
    const sandboxCrash = isWindowsSandboxInitCrash({ platform: process.platform, reason: details.reason, exitCode: details.exitCode })
    crashLogger.error('child-process-gone', undefined, {
      type: details.type,
      reason: details.reason,
      exitCode: details.exitCode,
      serviceName: details.serviceName,
      name: details.name,
      sandboxCrash,
    })
    if (!mainBootCompleted && sandboxCrash) sandboxInitCrashDetected = true
    if (details.type === 'GPU' && (details.reason === 'crashed' || details.reason === 'launch-failed' || details.reason === 'oom')) {
      bootCrashObserved = true
      cancelHealthyBootTimer?.()
      startupGuard?.recordGpuCrash()
    }
  })
  process.on('unhandledRejection', reason => {
    crashLogger.error('unhandled-rejection', reason)
  })
  process.on('uncaughtException', error => {
    crashLogger.error('uncaught-exception', error)
    if (quitting) return
    reportStartupFailure(error)
  })
}

async function start(): Promise<void> {
  // Additively trust OS-installed root CAs alongside Node's bundled Mozilla CAs (matching Chromium/Edge).
  installNodeSystemCaCertificates()
  const clientDir = resolve(__dirname, '../client')
  const config = resolveConfig(process.env, resolve(__dirname, '../..'))
  // All routes retain domain, protocol and port validation.
  const proxy = { ...config.proxy, allowNonStandardPorts: false }
  const userDataDir = app.getPath('userData')
  const preferences = await NetworkPreferences.open(userDataDir, {
    protection: safeStorage,
    onStorageIssue: issue => {
      crashLogger.warn('network-preferences-storage', undefined, {
        stage: issue.stage,
        reason: issue.reason,
        ...(issue.code ? { code: issue.code } : {}),
        ...(issue.errno !== undefined ? { errno: issue.errno } : {}),
      })
    },
  })
  const youtubeDirectIpv4 = createDirectIpv4Controller()
  const ytdlpSystemCa = createSystemCaController()
  const network = new NetworkPolicy(
    url => session.defaultSession.resolveProxy(url),
    preferences.domesticRouting,
    Date.now,
    15_000,
    systemProxyMode,
    preferences.mediaOptions,
    preferences.unavailableCredentials,
    youtubeDirectIpv4,
    ytdlpSystemCa,
  )
  preferences.attach(network)
  installNetworkPolicy(network)
  const media = new MediaRegistry({ config: proxy })
  const offlineFixtureRouter = !app.isPackaged && process.env.STREAM_SYNC_OFFLINE_E2E === '1'
    ? new PluginOfflineFixtureRouter()
    : null
  const isOfflineLoopbackUrl = (rawUrl: string): boolean => {
    try {
      const host = new URL(rawUrl).hostname.toLowerCase()
      return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
    } catch {
      return false
    }
  }
  const gateway = new MediaGateway(
    proxy,
    offlineFixtureRouter
      ? {
          resolve: async hostname => {
            if (offlineFixtureRouter.hasMediaHandler()) return ['93.184.216.34']
            throw new Error(`默认离线测试禁止真实媒体域名解析: ${hostname}`)
          },
          fetchImpl: async (input, init) => {
            const url = input instanceof Request ? input.url : String(input)
            const intercepted = await offlineFixtureRouter.mediaHandler(url, init)
            if (intercepted) return intercepted
            if (isOfflineLoopbackUrl(url)) return globalThis.fetch(input, init)
            throw new Error(`默认离线测试禁止真实媒体请求: ${url}`)
          },
        }
      : {},
  )
  const bundledLogoDir = app.isPackaged ? join(process.resourcesPath, 'team-logos') : undefined
  let danmakuFeatures: DanmakuFeatures
  let activityPreferences: ActivityPreferencesStore
  let backend: ReturnType<typeof createBackendRuntime> | undefined
  let startWindow: BrowserWindow | null = null
  let playerWindow: BrowserWindow | null = null
  let pipWindow: BrowserWindow | null = null
  let activeSecondaryPopout: SecondaryPopoutController | null = null
  const secondaryPopouts = new Set<SecondaryPopoutController>()
  const secondaryPopoutBoundsStore = createPopoutBoundsStore()
  let activeChatPopout: ChatPopoutController | null = null
  const chatPopouts = new Set<ChatPopoutController>()
  const chatPopoutBoundsStore = createPopoutBoundsStore()
  let audioMonitor: BrowserWindow | null = null
  let workspace!: WindowWorkspace
  const windowDocumentGenerations = new Map<number, number>()
  const navigatingWindows = new Set<number>()
  const loadedPrimaryWindows = new Set<number>()
  const bumpWindowGeneration = (id: number) => {
    windowDocumentGenerations.set(id, (windowDocumentGenerations.get(id) ?? 0) + 1)
  }
  const senderContext = new AsyncLocalStorage<{ senderId: number; generation: number } | undefined>()
  const primaryWindows = (): BrowserWindow[] =>
    [playerWindow, startWindow].filter((candidate): candidate is BrowserWindow => !!candidate && !candidate.isDestroyed())
  const primaryContents = (): WebContents[] =>
    primaryWindows().map(candidate => candidate.webContents).filter(target => !target.isDestroyed())
  const primaryWindowById = (senderId: number | undefined): BrowserWindow | null => {
    if (senderId === undefined) return null
    return primaryWindows().find(candidate => !candidate.webContents.isDestroyed() && candidate.webContents.id === senderId) ?? null
  }
  const isValidAppWindow = (candidate: BrowserWindow | null): candidate is BrowserWindow =>
    !!candidate && !candidate.isDestroyed() && !candidate.webContents.isDestroyed()
    && isAppDocument(candidate.webContents.mainFrame.url)
  const resolveOwnerWindow = (scope?: { senderId: number; generation: number }): BrowserWindow | null => {
    if (scope !== undefined) {
      if (scope.generation < 0 || navigatingWindows.has(scope.senderId)) return null
      const exact = primaryWindowById(scope.senderId)
      if (!isValidAppWindow(exact)) return null
      return windowDocumentGenerations.get(scope.senderId) === scope.generation ? exact : null
    }
    return primaryWindows().find(candidate => candidate.isFocused() && isValidAppWindow(candidate))
      ?? (isValidAppWindow(playerWindow) ? playerWindow : null)
      ?? (isValidAppWindow(startWindow) ? startWindow : null)
  }
  const isTrustedAppContents = (target: WebContents | null | undefined): boolean =>
    !!target && !target.isDestroyed() && (
      primaryContents().includes(target)
      || (!!pipWindow && !pipWindow.isDestroyed() && target === pipWindow.webContents)
    )
  const isSecondaryPopoutContents = (target: WebContents | null | undefined): boolean =>
    activeSecondaryPopout?.isPopoutContents(target) === true
  const isChatPopoutContents = (target: WebContents | null | undefined): boolean =>
    activeChatPopout?.isPopoutContents(target) === true
  let handlers: ReturnType<typeof installIpcHandlers> | undefined
  let releaseEmbeddedLoginIpc: (() => void) | undefined
  let releaseLoginCardIpc: (() => void) | undefined
  const e2e = process.env.STREAM_SYNC_E2E === '1'
  const offlineE2e = process.env.STREAM_SYNC_OFFLINE_E2E === '1'
  const testDiagnostics = primaryInstance
    ? createTestDiagnosticsLogger(userDataDir, {
        enabled: resolveTestDiagnosticsEnabled(process.env, app.isPackaged, windowTitleTag),
      })
    : NOOP_TEST_DIAGNOSTICS
  if (testDiagnostics.enabled) {
    testDiagnostics.record('session-start', {
      tag: windowTitleTag ?? null,
      version: appPackage.version,
      electron: process.versions.electron,
      windowMode,
      e2e,
      offlineE2e,
    })
  }
  const onGiftIconFailure = testDiagnostics.enabled
    ? (event: import('./giftIconRoute').GiftIconProxyFailureEvent) => { testDiagnostics.record('gift-icon-proxy', { ...event }) }
    : undefined
  const fixtureGiftIconPng = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAGUlEQVR4nGPwutfwnxLMMGrAqAGjBgwXAwCsTqcf4foJkAAAAABJRU5ErkJggg==',
    'base64',
  )
  const giftIcons = !app.isPackaged && offlineE2e
    ? new GiftIconProxy({
        offline: () => !(douyuToolsFixture && renewalFixture !== null),
        resolve: async () => ['93.184.216.34'],
        onFailure: onGiftIconFailure,
        fetchImpl: async (_url, init) => {
          await new Promise<void>((resolve, reject) => {
            if (init?.signal?.aborted) { reject(new DOMException('Aborted', 'AbortError')); return }
            const timer = setTimeout(resolve, 15)
            init?.signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new DOMException('Aborted', 'AbortError')) }, { once: true })
          })
          return new Response(new Uint8Array(fixtureGiftIconPng), {
            status: 200,
            headers: { 'content-type': 'image/png', 'content-length': String(fixtureGiftIconPng.byteLength) },
          })
        },
      })
    : new GiftIconProxy({ offline: offlineE2e, onFailure: onGiftIconFailure })
  // Releases are published on GitHub. E2E and offline E2E runs keep the unconfigured state
  // so no scenario reaches the network, even when backend.json points elsewhere.
  const defaultUpdateSource: AppUpdateSource | null = e2e || offlineE2e ? null : { kind: 'github', owner: 'Fy1ng', repository: 'Fy1Sync' }
  let backendConfig: { maxExtraStreams: number; updateSource: AppUpdateSource | null } = { maxExtraStreams: 0, updateSource: defaultUpdateSource }
  let danmakuStore: PrivateJsonStore<DanmakuFeaturesStorage> | undefined
  try {
    danmakuStore = new PrivateJsonStore<DanmakuFeaturesStorage>(userDataDir, 'douyu/danmaku-features.json')
    danmakuFeatures = new DanmakuFeatures({ load: () => danmakuStore!.load(), save: value => danmakuStore!.save(value) })
  } catch (error) {
    const backup = danmakuStore?.quarantineCorrupt() ?? null
    crashLogger.warn('danmaku-features-config-recovered', error, { backup })
    danmakuFeatures = new DanmakuFeatures({
      load: () => undefined,
      save: value => {
        if (!danmakuStore) throw new Error('danmaku-store-unavailable')
        danmakuStore.save(value)
      },
    })
  }
  let activityStore: PrivateJsonStore<ActivityPreferences> | undefined
  try {
    activityStore = new PrivateJsonStore<ActivityPreferences>(userDataDir, 'douyu/activity-preferences.json')
    activityPreferences = new ActivityPreferencesStore(activityStore)
  } catch (error) {
    const backup = activityStore?.quarantineCorrupt() ?? null
    crashLogger.warn('activity-preferences-config-recovered', error, { backup })
    activityPreferences = new ActivityPreferencesStore({
      load: () => undefined,
      save: value => {
        if (!activityStore) throw new Error('activity-store-unavailable')
        activityStore.save(value)
      },
    })
  }
  let backendStore: PrivateJsonStore<{ version: 1; maxExtraStreams?: number; updateSource?: unknown }> | undefined
  try {
    backendStore = new PrivateJsonStore<{ version: 1; maxExtraStreams?: number; updateSource?: unknown }>(userDataDir, 'backend.json')
    const raw = backendStore.load()
    if (raw !== undefined) {
      if (!raw || typeof raw !== 'object' || (raw as { version?: unknown }).version !== 1
        || Object.keys(raw).some(key => !['version', 'maxExtraStreams', 'updateSource'].includes(key))) throw new Error('Invalid backend configuration')
      const value = raw as { maxExtraStreams?: number; updateSource?: unknown }
      const maxExtraStreams = value.maxExtraStreams ?? 0
      if (!Number.isSafeInteger(maxExtraStreams) || maxExtraStreams < 0) throw new Error('Invalid stream limit')
      backendConfig = {
        maxExtraStreams,
        updateSource: e2e || offlineE2e
          ? null
          : value.updateSource === undefined
            ? defaultUpdateSource
            : value.updateSource === null
              ? null
              : parseAppUpdateSource(value.updateSource),
      }
    }
  } catch (error) {
    const backup = backendStore?.quarantineCorrupt() ?? null
    crashLogger.warn('backend-config-recovered', error, { backup })
  }
  const toolSettings: ToolSettings = await readFile(join(userDataDir, 'tools.json'), 'utf8')
    .then((text) => {
      const value = JSON.parse(text) as ToolSettings
      return { ffmpegPath: typeof value.ffmpegPath === 'string' ? value.ffmpegPath : undefined,
        ffprobePath: typeof value.ffprobePath === 'string' ? value.ffprobePath : undefined,
        ytdlpPath: typeof value.ytdlpPath === 'string' ? value.ytdlpPath : undefined }
    }).catch(() => ({}))
  const savedRoomFixtures = new Map<string, SavedRoomMetadata | null>()
  let douyuToolsFixture = false
  const douyuSentFixture: DouyuMessageInput[] = []
  let douyuSendFixtureOutcome: 'succeeded' | 'waiting-user' = 'succeeded'
  let activityFixtureOutcome: 'scheduled' | 'waiting-user' | 'succeeded' = 'scheduled'
  const activityRunsFixture: Array<{ accountId: string; room: string; kind: string }> = []
  const officialRoomFixture: string[] = []
  let renewalFixture: { stock: number; outcome: 'receipt-received' | 'unknown' } | null = null
  const renewalDonationsFixture: Array<{ accountId: string; room: string; propId: string; quantity: number }> = []
  const browserLogin = new ChromeLoginDriver({
    resolveProxy: platform => {
      if (platform !== 'youtube' && platform !== 'twitch') return undefined
      const media = preferences.mediaOptions()
      const unavailable = preferences.unavailableCredentials()
      const platformProxyKey = platform === 'youtube' ? 'youtubeProxyUrl' : 'twitchProxyUrl'
      if ((media.routing === 'custom' && (unavailable.all || unavailable.proxyKeys.includes('proxyUrl')))
        || (media.routing === 'platform' && isPlatformProxyEnabled(media, unavailable.proxyKeys)
          && (unavailable.all || unavailable.proxyKeys.includes(platformProxyKey)))) {
        return { kind: 'unsupported' }
      }
      return resolveLoginBrowserProxy(media, platform)
    },
  })
  const youtubeRotator = new YouTubeCookieRotator({
    enabled: !offlineE2e,
    proxy,
    network: () => network.mediaContext('youtube'),
  })
  mkdirSync(userDataDir,{recursive:true})
  let douyinSigning: DouyinSigningStore | undefined
  try { douyinSigning = new DouyinSigningStore(userDataDir, { protection: safeStorage }) }
  catch (error) { crashLogger.warn('douyin-signing-store-unavailable', error) }
  const embeddedLoginFixtures = !app.isPackaged && offlineE2e ? new EmbeddedLoginFixtures() : null
  const douyinEmbeddedLoginFixtures = !app.isPackaged && offlineE2e ? new DouyinEmbeddedLoginFixtures() : null
  const douyinHttpLoginFixtures = !app.isPackaged && offlineE2e ? new DouyinHttpLoginFixtures() : null
  const embeddedLogin = new EmbeddedLoginController({ owner: () => resolveOwnerWindow(senderContext.getStore()), domesticRouting: preferences.domesticRouting,
    cardPreload: join(__dirname, 'login-card-preload.cjs'),
    createCard: options => new LocalLoginCard({ ...options, installContextMenu }),
    attachContextMenu: installContextMenu,
    // Douyin logins run on the official login page, which follows the platform's own protocol
    // changes. The main-owned HTTP flow is kept, but only the offline suite still drives it.
    ...(douyinHttpLoginFixtures ? { douyinHttp: { createSession: (signal: AbortSignal) => new DouyinHttpLogin({ signal, proxy, network: () => network.context('douyin'),
      fetchImpl: douyinHttpLoginFixtures.transport(signal), resolve: async () => ['93.184.216.34'] }) } } : {}),
    fixture: async (request, browserSession) => {
      if (request.platform === 'douyin') await douyinEmbeddedLoginFixtures?.configure(request, browserSession)
      else await embeddedLoginFixtures?.configure(request, browserSession)
    } })
  // One reader serves browser imports and in-app logins: the official identity endpoint, then a
  // 64-pixel copy of the avatar. It sends no account action.
  const identityVerifier = browserIdentityVerifier(async (platform, url, init) => {
    const target = new URL(url)
    const headers = Object.fromEntries(new Headers(init.headers).entries())
    if (platform === 'huya' && target.hostname === 'user.huya.com') {
      if (target.protocol !== 'https:' || target.pathname !== '/user/getUserInfo'
        || target.port || target.username || target.password
        || !/^[1-9]\d{0,19}$/.test(target.searchParams.get('uid') ?? '')) {
        throw new Error('Unexpected Huya public profile URL')
      }
      delete headers.cookie
      delete headers.authorization
    }
    const requestPolicy = { ...proxy, hosts: [target.hostname], maxRedirects: 0 }
    const requestOptions = {
      method: init.method,
      headers,
      ...(typeof init.body === 'string' ? { body: init.body } : {}),
      signal: init.signal ?? undefined,
      manualRedirect: true,
      ...(platform === 'youtube' ? { maxHeaderSize: 256 * 1024 } : {}),
    }
    const result = platform === 'youtube'
      ? await runWithDirectIpv4Fallback({
          url,
          network: network.youtubeAuthContext(),
          directIpv4: youtubeDirectIpv4,
          signal: init.signal ?? undefined,
          run: authNetwork => safeFetch(url, requestPolicy, { ...requestOptions, network: authNetwork }),
        })
      : await safeFetch(url, requestPolicy, { ...requestOptions, network: network.context(platform) })
    return result.response
  }, bytes => {
    const image = nativeImage.createFromBuffer(Buffer.from(bytes))
    return image.isEmpty() ? undefined : image.resize({ width: 64, height: 64, quality: 'good' }).toDataURL()
  })
  const resolveSystemDefaultBrowser = () => detectDefaultBrowser({
    getApplicationInfoForProtocol: url => app.getApplicationInfoForProtocol(url),
    getApplicationNameForProtocol: url => app.getApplicationNameForProtocol(url),
  })
  const createLogin = (directory: string) => new LoginManager(directory, {
    driver: app.isPackaged && offlineE2e
      ? { login: () => Promise.reject(new Error('默认离线测试禁止外部浏览器登录')) }
      : browserLogin,
    protection: safeStorage,
    ...(offlineE2e ? {} : { detectDefaultBrowser: () => resolveSystemDefaultBrowser().then(toLoginBrowserKind) }),
    // The offline suite has no platform to ask.
    ...(offlineE2e ? {} : { identify: identityVerifier }),
    ...(douyinSigning && resolve(directory)===resolve(userDataDir) ? {douyinSigning} : {}),
    ...(resolve(directory) === resolve(userDataDir) ? { youtubeRotator } : {}),
    embeddedDriver: { async login(request) {
      const { platform, signal, destination } = request
      if (!app.isPackaged && offlineE2e && douyuToolsFixture && platform === 'douyu') {
        if (signal.aborted) throw new Error('Fixture login cancelled')
        if (destination?.startsWith('room:') || destination?.startsWith('fish-act:')) officialRoomFixture.push(destination)
        // A complete fixture login: the send path checks a device id and a username as well,
        // so a login lacking them would read as 已登录 but 不能发送.
        return [
          ...['acf_uid', 'acf_biz', 'acf_stk', 'acf_ct', 'acf_ltkid'].map((name, index) => ({ name, value: String(index + 1) })),
          { name: 'dy_did', value: 'f'.repeat(32) }, { name: 'acf_username', value: 'fixture-user' },
        ].map(({ name, value }) => ({ domain: '.douyu.com', path: '/', secure: true, session: true, name, value }))
      }
      if (app.isPackaged && offlineE2e) throw new Error('默认离线测试禁止真实登录窗口')
      return embeddedLogin.login(request)
    } },
  })
  const logins = createLogin(userDataDir)
  if (!offlineE2e) {
    youtubeRotator.startBackground(rotate => logins.rotateYoutubeCookiesInBackground(rotate))
  }
  let publishHuyaAccount: ((event: { accountEpoch: number }) => void) | undefined
  let platformHostRef: PlatformHostRouter | undefined
  let pluginAuthBridgeRef: PluginAuthBridge | undefined
  const builtinPlatformsEnabled = resolveBuiltinPlatformsEnabled(process.env)
  const isHuyaPluginAuthoritative = () => Boolean(platformHostRef?.isPluginOwned('huya') || !builtinPlatformsEnabled)
  const browserImportFixtures = !app.isPackaged && offlineE2e ? new BrowserImportFixtures() : null
  const douyinSendFixture = !app.isPackaged && offlineE2e ? new DouyinMessageFixtures() : null
  const bilibiliSendFixture = !app.isPackaged && offlineE2e ? new BilibiliMessageFixtures() : null
  const douyinMessages = new DouyinMessageSender({ proxy, cookieHeader:url => douyinSendFixture?.enabled && !douyinSendFixture.usesStoredLogin ? douyinSendFixture.header(url) : logins.cookieHeader('douyin',url),
    userAgent:douyinBrowserUserAgent(app.userAgentFallback),
    isLoginBusy:() => logins.loginInProgress('douyin'),
    signingMaterial:async (header,signal,accountUid) => {
      if (douyinSendFixture?.enabled && !douyinSendFixture.usesStoredLogin) {
        return douyinSendFixture.signingMaterial()
      }
      return logins.douyinSigningMaterial(header,signal,accountUid)
    },
    network:() => network.context('douyin'),
    ...(douyinSendFixture ? { fetchImpl:douyinSendFixture.request, resolve:async () => ['93.184.216.34'] } : {}),
  })
  const bilibiliMessages = new BilibiliMessageSender({
    proxy,
    cookieHeader: url => bilibiliSendFixture?.enabled ? bilibiliSendFixture.header(url) : logins.cookieHeader('bilibili', url),
    userAgent: douyinBrowserUserAgent(app.userAgentFallback),
    isLoginBusy: () => logins.loginInProgress('bilibili'),
    network: () => network.context('bilibili'),
    ...(bilibiliSendFixture ? { fetchImpl: bilibiliSendFixture.request, resolve: async () => ['93.184.216.34'] } : {}),
  })
  const huyaWiring = createHuyaMainWiring({
    packaged: app.isPackaged,
    offlineE2e,
    proxy,
    cookieHeader: url => logins.cookieHeader('huya', url),
    readCredentials: () => logins.readHuyaSendCredentials(),
    currentCredentialRevision: () => logins.credentialRevision('huya'),
    onAccountChange: event => {
      pluginAuthBridgeRef?.syncExternalAccountEpoch('huya', event.accountEpoch)
      if (!isHuyaPluginAuthoritative()) publishHuyaAccount?.(event)
    },
    onVerifiedNickname: (uid, nickname, credRev) => logins.updateVerifiedHuyaNickname(uid, nickname, credRev),
    isLoginBusy: () => logins.loginInProgress('huya'),
    network: () => network.context('huya'),
    resolveLiveRoom: room => resolveHuyaDanmakuRoom(room, createResolverDeps(proxy, media.register).fetchText),
    readLiveOnTvPanel: (room, signal) => readHuyaOnTvPanel(room, signal, network.context('huya')),
  })
  const huyaSendFixture = huyaWiring.fixture
  const huyaMessages = huyaWiring.huyaMessages
  const nativeFetch = globalThis.fetch
  if (offlineE2e) {
    globalThis.fetch = async (input, init) => {
      if (/^https?:/i.test(input instanceof Request ? input.url : String(input))) throw new Error('默认离线测试禁止网络请求')
      return nativeFetch(input, init)
    }
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (_details, callback) => callback({ cancel: true }))
  }
  let fixtureRequest: ((url: string) => Promise<Response>) | undefined
  const toolUpdateNetwork = () => offlineE2e ? { route: async () => ({ kind: 'direct' as const }) } : network.mediaContext('youtube')
  const toolUpdateTransport = createOfficialToolTransport({ network: toolUpdateNetwork })
  const managedYtdlp = new ManagedYtdlp(userDataDir, {
    baselineVersion: app.isPackaged ? toolsLock.ytdlpVersion : undefined,
    baselinePath: app.isPackaged
      ? () => locateTool('yt-dlp', {}, {}, { bundledDir: join(process.resourcesPath, 'tools') }).catch(() => undefined)
      : undefined,
    network: toolUpdateNetwork,
    transport: (url, init) => fixtureRequest ? fixtureRequest(url) : toolUpdateTransport(url, init),
  })
  mkdirSync(userDataDir, { recursive: true })
  let douyuAccounts: DouyuAccountManager | undefined
  let douyuTasks: DouyuTaskManager | undefined
  let douyuMessageSender: DouyuMessageSender | undefined
  const douyuGatewayCoordinator = new DouyuGatewayCoordinator()
  let releaseAccountEvents: (() => void) | undefined
  let douyuAccountsStore: PrivateJsonStore<DouyuAccountStorage> | undefined
  try {
    douyuAccountsStore = new PrivateJsonStore<DouyuAccountStorage>(userDataDir, 'douyu/accounts.json')
    douyuAccounts = new DouyuAccountManager(userDataDir, { defaultLogin: logins, createLogin, store: douyuAccountsStore })
  } catch (error) {
    const backup = douyuAccountsStore?.quarantineCorrupt() ?? null
    crashLogger.warn('douyu-accounts-config-recovered', error, { backup })
    try {
      douyuAccounts = new DouyuAccountManager(userDataDir, {
        defaultLogin: logins,
        createLogin,
        store: {
          load: () => undefined,
          save: value => {
            if (!douyuAccountsStore) throw new Error('douyu-accounts-store-unavailable')
            douyuAccountsStore.save(value)
          },
        },
      })
    } catch (fallbackError) {
      crashLogger.warn('douyu-accounts-config-unavailable', fallbackError)
      console.error('斗鱼账号配置不可用, 原文件已保留.')
    }
  }
  if (douyuAccounts) {
    let taskStore: PrivateJsonStore<DouyuTaskStorage> | undefined
    try {
      taskStore = new PrivateJsonStore<DouyuTaskStorage>(userDataDir, 'douyu/tasks.json')
      const actions = new DouyuActions({ proxy, cookieHeader: (id, url) => douyuAccounts!.cookieHeader(id, url),
        readFanEligibility: async (id, room, signal) => {
          const state = await douyuMessageSender!.inspect(id, room, signal, 'fan')
          return { accountId: id, uid: state.uid, room, checkedAt: state.checkedAt, source: state.source, eligible: state.fanEligible }
        },
      })
      douyuMessageSender = new DouyuMessageSender({ proxy, networkRuntimePath, gatewayCoordinator: douyuGatewayCoordinator,
        cookieHeader: (id, url) => douyuAccounts!.cookieHeader(id, url), deliveryTracker: danmakuFeatures?.deliveries })
      const taskOptions = {
        save: (value: DouyuTaskStorage) => {
          if (!taskStore) throw new Error('douyu-tasks-store-unavailable')
          taskStore.save(value)
        },
        run: async (task: Parameters<ConstructorParameters<typeof DouyuTaskManager>[0]['run']>[0], signal: AbortSignal) => {
          if (!app.isPackaged && offlineE2e && douyuToolsFixture) {
            if (signal.aborted) throw new DOMException('Fixture activity cancelled', 'AbortError')
            if (isDouyuActivityKind(task.kind)) {
              if (activityRunsFixture.length >= 128) throw new Error('Fixture activity limit reached')
              activityRunsFixture.push({ accountId: task.accountId, room: task.room, kind: task.kind })
              if (activityFixtureOutcome === 'scheduled') return { status: 'scheduled' as const, message: '离线活动状态：等待官方时间', nextRunAt: Date.now() + 60_000 }
              return { status: activityFixtureOutcome, message: activityFixtureOutcome === 'waiting-user' ? '离线活动状态：请完成人工验证' : '离线活动测试完成' }
            }
            return { status: 'succeeded' as const, message: task.kind === 'yuba-sign' ? '离线鱼吧签到测试完成' : '离线签到测试完成' }
          }
          return actions.run(task, signal, { fishing: activityPreferences?.get().fishing, treasure: activityPreferences?.get().treasure })
        },
        sendMessage: async (input: DouyuMessageInput, signal: AbortSignal) => {
          if (!app.isPackaged && offlineE2e && douyuToolsFixture) {
            if (signal.aborted) throw new DOMException('Fixture send cancelled', 'AbortError')
            if (douyuSentFixture.length >= 64) throw new Error('Fixture send limit reached')
            douyuSentFixture.push({ ...input })
            return { status: douyuSendFixtureOutcome, nextAllowedAt: null,
              message: douyuSendFixtureOutcome === 'succeeded' ? '离线弹幕发送回执' : '离线发送结果待核对' }
          }
          return douyuMessageSender!.send(input, signal)
        },
      }
      try {
        douyuTasks = new DouyuTaskManager({ load: () => taskStore!.load(), ...taskOptions })
      } catch (taskError) {
        const backup = taskStore.quarantineCorrupt()
        crashLogger.warn('douyu-tasks-config-recovered', taskError, { backup })
        douyuTasks = new DouyuTaskManager({ load: () => undefined, ...taskOptions })
      }
      douyuTasks.setActiveAccount(douyuAccounts.activeAccountId)
      releaseAccountEvents = douyuAccounts.subscribe(event => {
        if (event.type === 'invalidated' || event.type === 'removed') {
          douyuTasks!.pauseAccount(event.accountId, '账号登录状态已变化，请重新启动任务')
          douyuMessageSender?.invalidateAccount(event.accountId)
        }
        douyuTasks!.setActiveAccount(douyuAccounts!.activeAccountId)
      })
    } catch (error) {
      douyuTasks?.dispose()
      douyuMessageSender?.dispose()
      douyuTasks = undefined
      crashLogger.warn('douyu-tasks-config-unavailable', error)
      console.error('斗鱼任务配置不可用, 原文件已保留.')
    }
  }
  let platformRooms: ReturnType<typeof registerPlatformRoomFeatures> | undefined
  let pluginManager: PluginManager | undefined
  let pluginToolsBridge: PluginToolsBridge | undefined
  const pluginAuthBridge = new PluginAuthBridge({
    logins,
    douyuAccounts,
    emitHostEvent: (topic, data) => pluginManager?.emitHostEvent(topic, data),
    ...(offlineFixtureRouter ? { offlineAuthHandler: offlineFixtureRouter.authHandler } : {}),
  })
  pluginAuthBridgeRef = pluginAuthBridge
  offlineFixtureRouter?.setAuthLayersChangedListener(() => {
    for (const platform of pluginAuthBridge.clearOfflineSyncCache(true)) {
      pluginToolsBridge?.invalidateAuth(platform)
    }
  })
  const notifyPluginAuthChanged = (platform: string, detail?: Record<string, unknown>) => {
    pluginToolsBridge?.invalidateAuth(platform)
    const accountEpoch = pluginAuthBridge.notifyAuthChanged(platform, detail)
    if (platform === 'huya' && isHuyaPluginAuthoritative()) {
      publishHuyaAccount?.({ accountEpoch })
    }
    return accountEpoch
  }
  let bilibiliLoginGeneration = 0
  const refreshBilibili = () => {
    bilibiliLoginGeneration++
    bilibiliMessages.invalidate()
    platformRooms?.invalidateBilibili()
    relay.refreshPlatform('bilibili')
  }
  const playbackLogins = {
    async login(platform: LoginPlatform) {
      backend?.following.invalidate(platform)
      if (platform === 'douyu') return douyuAccounts ? douyuAccounts.loginActive() : Promise.reject(new DouyuAccountError('storage-failed'))
      if (platform === 'douyin') {
        douyinMessages.invalidate()
        notifyPluginAuthChanged('douyin', { busy: true })
        try { return await logins.login(platform) }
        finally { douyinMessages.invalidate(); backend?.following.invalidate('douyin'); relay.refreshPlatform('douyin'); notifyPluginAuthChanged('douyin') }
      }
      if (platform === 'bilibili') {
        refreshBilibili()
        notifyPluginAuthChanged('bilibili', { busy: true })
        try { return await logins.login(platform) } finally { refreshBilibili(); backend?.following.invalidate('bilibili'); notifyPluginAuthChanged('bilibili') }
      }
      if (platform === 'huya') {
        huyaMessages.invalidate()
        notifyPluginAuthChanged('huya', { busy: true })
        try { return await logins.login(platform) } finally { huyaMessages.invalidate(); backend?.following.invalidate('huya'); relay.refreshPlatform('huya'); notifyPluginAuthChanged('huya') }
      }
      notifyPluginAuthChanged(platform, { busy: true })
      try { return await logins.login(platform) } finally { backend?.following.invalidate(platform); notifyPluginAuthChanged(platform) }
    },
    async logout(platform: LoginPlatform) {
      backend?.following.invalidate(platform)
      if (platform === 'douyu') return douyuAccounts ? douyuAccounts.logoutActive() : Promise.reject(new DouyuAccountError('storage-failed'))
      if (platform === 'douyin') { douyinMessages.invalidate(); notifyPluginAuthChanged('douyin', { busy: true }); try { await logins.logout(platform) } finally { douyinMessages.invalidate(); backend?.following.invalidate('douyin'); relay.refreshPlatform('douyin'); notifyPluginAuthChanged('douyin') } return }
      if (platform === 'bilibili') {
        refreshBilibili()
        notifyPluginAuthChanged('bilibili', { busy: true })
        try { return await logins.logout(platform) } finally { refreshBilibili(); backend?.following.invalidate('bilibili'); notifyPluginAuthChanged('bilibili') }
      }
      if (platform === 'huya') {
        huyaMessages.invalidate()
        notifyPluginAuthChanged('huya', { busy: true })
        try { await logins.logout(platform) } finally { huyaMessages.invalidate(); backend?.following.invalidate('huya'); relay.refreshPlatform('huya'); notifyPluginAuthChanged('huya') }
        return
      }
      notifyPluginAuthChanged(platform, { busy: true })
      try { return await logins.logout(platform) } finally { backend?.following.invalidate(platform); notifyPluginAuthChanged(platform) }
    },
    async loginStatus() {
      const status = await logins.loginStatus()
      return { ...status, douyu: douyuAccounts ? await douyuAccounts.activeLoginStatus()
        : { loggedIn: false, cookieCount: 0, authKeysPresent: [], expiresAt: null, hasSessionCookies: false } }
    },
    cookieHeader: (platform: EmbeddedLoginPlatform, url?: string) => platform === 'douyu'
      ? douyuAccounts ? douyuAccounts.activeCookieHeader(url) : Promise.resolve('')
      : logins.cookieHeader(platform, url),
    twitchAuthorization: (url?: string) => logins.twitchAuthorization(url),
    youtubeAuthRevision: () => logins.credentialRevision('youtube'),
  }
  const browserImports = new BrowserLoginImport({
    supported: process.platform === 'win32' || !!browserImportFixtures,
    offlineDisabled: offlineE2e && !browserImportFixtures,
    userAgent: douyinBrowserUserAgent(app.userAgentFallback),
    ...(browserImportFixtures
      ? { discover: browserImportFixtures.discover, closeBrowser: browserImportFixtures.closeBrowser }
      : offlineE2e
        ? {}
        : { detectDefaultBrowser: resolveSystemDefaultBrowser }),
    read: browserImportFixtures?.read ?? (offlineE2e
      ? () => Promise.reject(new BrowserImportError('browser-import-verification-failed'))
      : browserCookieReader({ executable: app.isPackaged
        ? join(process.resourcesPath, 'native', 'browser-credentials.exe') : join(__dirname, '..', 'native', 'browser-credentials.exe') })),
    verify: browserImportFixtures?.verify ?? (offlineE2e
      ? () => Promise.reject(new BrowserImportError('browser-import-verification-failed'))
      : identityVerifier),
    write: async (platform, cookies, identity, target, signal, options) => {
      if (platform === 'douyu') {
        if (!douyuAccounts) throw new DouyuAccountError('storage-failed')
        const accountId = await douyuAccounts.importCookies(cookies, identity, target, signal)
        relay.refreshPlatform('douyu')
        return { accountId }
      }
      if (platform === 'douyin') douyinMessages.invalidate()
      if (platform === 'bilibili') bilibiliMessages.invalidate()
      if (platform === 'huya') huyaMessages.invalidate()
      backend?.following.invalidate(platform)
      notifyPluginAuthChanged(platform, { busy: true })
      try {
        const result = await logins.importCookies(platform, cookies, identity, signal, options?.douyinSigning, options?.cookieScope, options?.youtubeKeepalive)
        return result.signingReady === undefined ? {} : { signingReady: result.signingReady }
      } finally {
        if (platform === 'douyin') douyinMessages.invalidate()
        if (platform === 'huya') huyaMessages.invalidate()
        if (platform === 'huya' || platform === 'douyin') relay.refreshPlatform(platform)
        if (platform === 'bilibili') refreshBilibili()
        backend?.following.invalidate(platform)
        notifyPluginAuthChanged(platform)
      }
    },
  })
  let providerCacheHome: string | undefined
  try { providerCacheHome = privateDirectory(userDataDir, join(userDataDir, 'provider-cache')) }
  catch (error) { crashLogger.warn('provider-cache-dir-unavailable', error) }
  try {
    const legacyYtdlpConfigDir = containedPath(userDataDir, join(userDataDir, 'ytdlp-config'))
    await cleanupStaleYtDlpConfigs(legacyYtdlpConfigDir)
  } catch (error) {
    crashLogger.warn('ytdlp-legacy-config-cleanup-failed', error)
  }
  const toolContext = {
    ...(app.isPackaged ? { bundledDir: join(process.resourcesPath, 'tools') }
      : { providerDir: resolve(__dirname, '../../.packaging/tools/provider') }),
    managedYtdlp: () => managedYtdlp.activePath(),
    providerCacheHome,
  }
  const tools = new DesktopTools(toolSettings, toolContext, managedYtdlp, process.env, !app.isPackaged)
  const diagnostics = new AcquisitionDiagnostics({
    app: { version: appPackage.version, electron: process.versions.electron, node: process.versions.node,
      platform: process.platform === 'win32' || process.platform === 'darwin' || process.platform === 'linux' ? process.platform : 'unknown',
      arch: ['x64', 'arm64', 'ia32', 'arm'].includes(process.arch) ? process.arch as 'x64' | 'arm64' | 'ia32' | 'arm' : 'unknown', packaged: app.isPackaged },
    tools, loginStatus: () => playbackLogins.loginStatus(),
  })
  const youtubeDiagnostics: YtDlpDiagnostic[] = []
  const ytdlp = new YtDlpRunner({ electronPath: process.execPath, networkRuntimePath, cookies: logins, settings: toolSettings, toolContext,
    directIpv4: youtubeDirectIpv4,
    systemCa: ytdlpSystemCa,
    diagnostic: e2e ? event => { youtubeDiagnostics.push(event); if (youtubeDiagnostics.length > 100) youtubeDiagnostics.shift() } : undefined,
  })
  pluginToolsBridge = new PluginToolsBridge({
    runYtDlp: (url, adaptive, context, options) => ytdlp.resolve(url, adaptive, context, undefined, options),
    network: platform => network.mediaContext(platform),
    authBridge: pluginAuthBridge,
    ...(offlineFixtureRouter ? { offlineYtDlpHandler: offlineFixtureRouter.ytdlpHandler } : {}),
    offlineFailClosed: offlineE2e,
  })
  const pluginNetworkBridge = new PluginNetworkBridge({
    proxy,
    authBridge: pluginAuthBridge,
    network: platform => network.context(platform),
    mediaNetwork: platform => network.mediaContext(platform),
    ...(offlineFixtureRouter ? {
      offlineNetHandler: offlineFixtureRouter.netHandler,
      offlineStreamHandler: offlineFixtureRouter.streamHandler,
    } : {}),
    offlineFailClosed: offlineE2e,
  })
  const pluginSocketBridge = new PluginSocketBridge({
    authBridge: pluginAuthBridge,
    network: platform => network.context(platform),
    ...(offlineFixtureRouter ? { offlineSocketHandler: offlineFixtureRouter.socketHandler } : {}),
    offlineFailClosed: offlineE2e,
  })
  if (offlineFixtureRouter) {
    if (huyaSendFixture) {
      offlineFixtureRouter.registerLayer('huya', {
        net: (input, signal) => huyaSendFixture.pluginNetRequest(input, signal),
        stream: async (input, signal) => {
          const chunks = huyaSendFixture.openPluginSliceStream(input.url, signal)
          if (!chunks) return null
          return {
            status: 200,
            ok: true,
            url: input.url,
            headers: { 'content-type': 'application/octet-stream' },
            chunks,
          }
        },
        socket: input => (new URL(input.url).hostname === 'cdnws.api.huya.com' ? huyaSendFixture.openPluginSocket() : null),
        auth: {
          getStatus: platform => (platform === 'huya' ? huyaSendFixture.pluginAuthStatus() : null),
          getRevisionSync: platform => (platform === 'huya' ? huyaSendFixture.pluginAuthRevision() : null),
          getCredentialRevisionSync: platform => (platform === 'huya' ? huyaSendFixture.pluginCredentialRevision() : null),
          getCookieHeader: async (platform, url) => (platform === 'huya' ? huyaSendFixture.header(url) : undefined),
          getPlatformCredentials: async (platform, scope) => (platform === 'huya' ? huyaSendFixture.pluginCredentialSnapshot(scope) : undefined),
        },
      }, OFFLINE_LAYER_PRIORITY.platformSend)
    }
    if (bilibiliSendFixture) {
      offlineFixtureRouter.registerLayer('bilibili', {
        net: (input, signal) => bilibiliSendFixture.pluginNetRequest(input, signal),
        socket: input => (bilibiliSendFixture.enabled && new URL(input.url).hostname.endsWith('.chat.bilibili.com')
          ? bilibiliSendFixture.socket()
          : null),
        auth: {
          getStatus: platform => (platform === 'bilibili' ? bilibiliSendFixture.pluginAuthStatus() : null),
          getRevisionSync: platform => (platform === 'bilibili' ? bilibiliSendFixture.pluginAuthRevision() : null),
          getCookieHeader: async (platform, url) => (platform === 'bilibili' && bilibiliSendFixture.enabled
            ? bilibiliSendFixture.header(url)
            : undefined),
        },
      }, OFFLINE_LAYER_PRIORITY.platformSend)
    }
    if (douyinSendFixture) {
      offlineFixtureRouter.registerLayer('douyin', {
        net: (input, signal) => douyinSendFixture.pluginNetRequest(input, signal),
        socket: input => (douyinSendFixture.enabled && new URL(input.url).hostname.endsWith('.douyin.com')
          ? douyinSendFixture.socket()
          : null),
        auth: {
          getStatus: platform => (platform === 'douyin' ? douyinSendFixture.pluginAuthStatus() : null),
          getRevisionSync: platform => (platform === 'douyin' ? douyinSendFixture.pluginAuthRevision() : null),
          getCookieHeader: async (platform, url) => (platform === 'douyin' && douyinSendFixture.enabled && !douyinSendFixture.usesStoredLogin
            ? douyinSendFixture.header(url)
            : undefined),
          getPlatformCredentials: async (platform, scope) => {
            if (platform !== 'douyin' || !douyinSendFixture.enabled || douyinSendFixture.usesStoredLogin) return undefined
            const signing = douyinSendFixture.signingMaterial()
            if (scope === 'signing') return signing
            return signing ? { cookieHeader: await douyinSendFixture.header('https://live.douyin.com/'), signing } : null
          },
        },
      }, OFFLINE_LAYER_PRIORITY.platformSend)
    }
    offlineFixtureRouter.registerLayer('saved-rooms', {
      net: createSavedRoomOfflineNetHandler(savedRoomFixtures),
    }, OFFLINE_LAYER_PRIORITY.savedRooms)
  }
  const bundledPluginsDir = resolveBundledPluginsDir({
    env: process.env,
    isPackaged: app.isPackaged,
    mainDir: __dirname,
    e2e,
    offlineE2e,
  })
  const platformHost = new PlatformHostRouter({
    builtinPlatformsEnabled,
    networkBridge: pluginNetworkBridge,
    toolsBridge: pluginToolsBridge,
    deferCatalogReady: !initialPluginSafeMode && Boolean(bundledPluginsDir),
  })
  platformHostRef = platformHost
  const bufferDiagnostics: unknown[] = []
  const trackStats = () => ({ segments: 0, bytes: 0, firstSq: null as number | null, lastSq: null as number | null, gaps: 0, repeated: 0, maxHeadLag: 0 })
  const adaptiveStats = { rounds: 0, statuses: {} as Record<string, number>, httpErrors: 0, probes: 0, reconnects: 0, fallback: false,
    video: trackStats(), audio: trackStats() }
  const diagnoseBuffer = (event: unknown) => {
    bufferDiagnostics.push(event)
    if (bufferDiagnostics.length > 1000) bufferDiagnostics.shift()
    if (!event || typeof event !== 'object') return
    const entry = event as Record<string, unknown>
    if (entry.phase === 'http-response' && typeof entry.status === 'number') {
      const key = String(entry.status)
      adaptiveStats.statuses[key] = (adaptiveStats.statuses[key] ?? 0) + 1
    }
    if (entry.phase === 'http-error') adaptiveStats.httpErrors++
    if (entry.track === 'probe') adaptiveStats.probes++
    if (entry.state === 'reconnecting') adaptiveStats.reconnects++
    if (entry.notice) adaptiveStats.fallback = true
    if (entry.phase === 'written' && (entry.track === 'video' || entry.track === 'audio')
      && typeof entry.sq === 'number' && typeof entry.head === 'number' && typeof entry.bytes === 'number') {
      const track = adaptiveStats[entry.track]
      track.firstSq ??= entry.sq
      if (track.lastSq !== null) {
        if (entry.sq > track.lastSq + 1) track.gaps += entry.sq - track.lastSq - 1
        if (entry.sq <= track.lastSq) track.repeated++
      }
      track.lastSq = entry.sq
      track.segments++
      track.bytes += entry.bytes
      track.maxHeadLag = Math.max(track.maxHeadLag, entry.head - entry.sq)
    }
  }
  const buffer = new BufferManager({ userDataDir, lowLatencyByDefault: true, ffmpegPath: () => locateTool('ffmpeg', toolSettings, process.env, toolContext),
    pullAdaptive: e2e ? async (source, options) => {
      adaptiveStats.rounds++
      try { return await pullAdaptive(source, { ...options,
        progress: diagnoseBuffer,
        fetchImpl: async (input, init) => {
          const started = Date.now()
          const sq = Number(new URL(input instanceof Request ? input.url : input).searchParams.get('sq'))
          try {
            const response = await fetch(input, init)
            const rawHead = response.headers.get('x-head-seqnum')
            diagnoseBuffer({ phase: 'http-response', sq, status: response.status,
              head: rawHead && /^\d+$/.test(rawHead) ? Number(rawHead) : null, elapsedMs: Date.now() - started })
            return response
          } catch (error) {
            const cause = error && typeof error === 'object' && 'cause' in error ? error.cause : undefined
            const code = cause && typeof cause === 'object' && 'code' in cause && typeof cause.code === 'string' && /^[A-Z0-9_]{1,60}$/.test(cause.code) ? cause.code : 'request-failed'
            diagnoseBuffer({ phase: 'http-error', sq, code, elapsedMs: Date.now() - started })
            throw error
          }
        },
      }) }
      catch (error) {
        if (error instanceof AdaptivePullError) diagnoseBuffer({ code: error.code, status: error.status })
        throw error
      }
    } : undefined,
  })
  if (e2e) buffer.subscribe(diagnoseBuffer)
  // Default offline tests inject identity metadata only at this main-process boundary.
  // Packaged/production builds expose no mapping or arbitrary-page injection capability.
  let roomFixture: ((room: string) => string) | undefined
  const roomResolver = createDouyuRoomResolver(proxy, async (input, init) => {
    const url = input instanceof Request ? input.url : String(input)
    if (!app.isPackaged && offlineE2e && /^https:\/\/m\.douyu\.com\/[1-9][0-9]{0,11}$/.test(url)) {
      if (!roomFixture) throw new Error('Identity fixture has not been installed')
      return new Response(roomFixture(new URL(url).pathname.slice(1)))
    }
    return globalThis.fetch(input, init)
  }, offlineE2e ? async () => ['8.8.8.8'] : undefined)
  const acquisition = new Acquisition({ buffer, logins: playbackLogins, diagnostics, platformHost, builtinPlatformsEnabled,
    runYtDlp: (url, adaptive, context, diagnostic) => ytdlp.resolve(url, adaptive, context, diagnostic), network: platform => network.mediaContext(platform),
    mediaInput: (url, headers, context, access) => gateway.register(url, headers, context, access), proxy, resolveDouyuRoom: offlineE2e ? roomResolver.resolve : undefined,
    preferHardwareCodecs: () => {
      const startupDisabled = startupGuard ? !startupGuard.hardwareAccelerationState().enabled : false
      return !hardwareAccelerationDisabled
        && !startupDisabled
        && effectiveDecoderPreferenceState(decoderPreferences.get(), startupDisabled).effectiveMode !== 'software'
    },
    ensureTools: async (platform) => {
      if (offlineE2e && !(offlineFixtureRouter?.hasTransportLayer() && platform && platformHost.isPluginOwned(platform))) {
        throw new Error('默认离线测试禁止真实平台取流')
      }
      await locateTool('ffmpeg', toolSettings, process.env, toolContext)
      await locateTool('ffprobe', toolSettings, process.env, toolContext)
      if (platform === 'youtube' && !offlineFixtureRouter?.hasTransportLayer()) await locateTool('yt-dlp', toolSettings, process.env, toolContext)
    },
  })
  // Offline E2E drives events through the real IPC subscriptions, without a live room.
  const resolveHuyaRoom = huyaWiring.resolveHuyaRoom
  const bilibiliCookieHeader = (url: string) => logins.loginInProgress('bilibili') ? Promise.resolve('') : playbackLogins.cookieHeader('bilibili', url)
  const relay = new DanmakuRelay({ platformHost, builtinPlatformsEnabled, huya: huyaWiring.relayHuyaDeps,
    bilibili: {
      cookieHeader: bilibiliCookieHeader,
      createSocket: url => bilibiliSendFixture?.enabled ? bilibiliSendFixture.socket() : createNetworkSocket(url, 'bilibili', { network: network.context('bilibili') }),
      ...(offlineE2e ? {
        resolveRoom: async room => {
          if (bilibiliSendFixture?.enabled) return bilibiliSendFixture.danmakuRoom(room)
          throw new Error('默认离线测试禁止真实哔哩哔哩弹幕查询')
        },
      } : {}),
    },
    douyin: {
      resolveRoom: async webRoom => {
        if (douyinSendFixture?.enabled) return douyinSendFixture.room(webRoom)
        if (offlineE2e) throw new Error('默认离线测试禁止真实抖音弹幕查询')
        const context = network.context('douyin')
        const deps = createResolverDeps(proxy, media.register, undefined, context)
        return resolveDouyinDanmakuRoom(webRoom, { ...deps,
          cookieHeader: requestUrl => logins.cookieHeader('douyin', requestUrl),
        })
      },
      createSocket: (url, headers) => douyinSendFixture?.enabled ? douyinSendFixture.socket() : createNetworkSocket(url, 'douyin', { headers, network: network.context('douyin') }),
    },
    ...(e2e ? { createSocket: () => ({ send() {}, close() {}, addEventListener() {} }) } : {}) })
  preferences.onChanged = () => backend?.streams.refreshLimits()
  let douyuLotteryFixture: { payload: unknown; catalog?: DouyuGiftCatalog } | undefined
  const douyuLotteryOpened: string[] = []
  const offlineLottery = offlineE2e && !app.isPackaged
  const douyuLotteryReader = offlineLottery ? new DouyuLotteryReader({
    proxy,
    resolve: async () => ['8.8.8.8'],
    fetchImpl: async (input, init) => {
      const url = new URL(String(input))
      if (init?.method !== 'GET' || url.origin !== 'https://www.douyu.com' || url.pathname !== '/member/lottery/activity_info') {
        throw new Error('Unexpected offline lottery request')
      }
      return Response.json(douyuLotteryFixture?.payload ?? { error: 0, data: {} }, { headers: { Date: new Date().toUTCString() } })
    },
    readCatalog: async room => {
      const catalog = douyuLotteryFixture?.catalog
      if (catalog?.room !== room) throw new Error('Offline lottery catalog unavailable')
      return catalog
    },
  }) : undefined
  const desktopNotifications = new DesktopNotifier({
    isSupported: () => !hiddenTestWindows && Notification.isSupported(),
    create: options => new Notification(options),
    onActivate: showMainWindow,
  })
  let followingFixturesInstalled = false
  const offlineFollowingSources: FollowingSourceSummary[] = []
  const offlineFollowingLists = new Map<FollowingPlatform, FollowingListResult>()
  const followingOfflineFixture = !app.isPackaged && offlineE2e ? {
    isActive: () => followingFixturesInstalled,
    listSources: () => structuredClone(offlineFollowingSources),
    read: async (request: { platform: FollowingPlatform }) => {
      const fixture = offlineFollowingLists.get(request.platform)
      if (!fixture) throw new FeatureApiError('following-login-required')
      return structuredClone(fixture)
    },
  } : undefined
  const pluginAwareRoomMetadataCollector = createRoomMetadataCollector({
    proxy,
    userDataDir,
    resolveRoom: roomResolver.resolve,
    platformHost,
    builtinPlatformsEnabled,
  })
  backend = createBackendRuntime({
    userDataDir, bundledLogoDir, proxy, acquisition, relay, danmaku: danmakuFeatures, accounts: douyuAccounts, tasks: douyuTasks,
    sender: douyuMessageSender, resolveRoom: roomResolver.resolve, activityPreferences, ...backendConfig,
    platformHost,
    builtinPlatformsEnabled,
    maxExtraStreams: preferences.extraStreamLimit,
    gatewayCoordinator: douyuGatewayCoordinator, networkRuntimePath, watchEnabled: !offlineE2e,
    onboardingBootstrap,
    onDiagnostic: (event, error, fields) => crashLogger.warn(event, error, fields),
    douyuLotteryReader,
    openDouyuLotteryExternal: offlineE2e ? async url => {
      if (offlineLottery && douyuLotteryOpened.length < 32) douyuLotteryOpened.push(url)
    } : undefined,
    roomMetadataCollector: offlineE2e ? async (room, signal) => {
      if (platformHost.isPluginOwned(room.platform)) {
        return pluginAwareRoomMetadataCollector(room, signal)
      }
      const fixture = savedRoomFixtures.get(room.input)
      if (!fixture) throw new Error('Offline metadata fixture unavailable')
      return { ...structuredClone(fixture), collectedAt: Date.now() }
    } : undefined,
    esportsResolve: offlineE2e ? async () => ['93.184.216.34'] : undefined,
    allowPrivate: () => {
      try { return preferences.mediaOptions().allowPrivate === true } catch { return false }
    },
    bilibiliCookieHeader,
    liveSearchRunner: offlineE2e ? async () => [] : undefined,
    followingAuth: {
      localLoginStatus: () => logins.localLoginStatus(),
      loginInProgress: platform => logins.loginInProgress(platform),
      readRevision: platform => logins.readRevision(platform),
      cookieHeader: (platform, url) => logins.cookieHeader(platform, url),
      readHuyaSendCredentials: () => logins.readHuyaSendCredentials(),
      twitchAuthorization: url => logins.twitchAuthorization(url),
      withYoutubeReadOnlyCookies: (cb, signal) => logins.withYoutubeReadOnlyCookies(cb, signal),
    },
    followingOfflineFixture,
    ffmpegPath: () => locateTool('ffmpeg', toolSettings, process.env, toolContext),
    ffprobePath: () => locateTool('ffprobe', toolSettings, process.env, toolContext),
    buffer,
    validatePng: bytes => { const value = nativeImage.createFromBuffer(bytes); return !value.isEmpty() },
    chooseCaptureDestination: async (kind, defaultFileName) => {
      const scope = senderContext.getStore()
      const owner = resolveOwnerWindow(scope)
      if (scope !== undefined && !owner) return null
      const title = kind === 'png' ? '保存播放截图' : kind === 'gif' ? '保存 GIF' : '保存录屏'
      const filterName = kind === 'mp4' ? 'MP4 视频' : kind === 'webm' ? 'WebM 视频' : kind.toUpperCase()
      const dialogOptions = { title,
        defaultPath: defaultFileName && !defaultFileName.includes('/') && !defaultFileName.includes('\\')
          ? defaultFileName
          : `Fy1Sync-${Date.now()}.${kind}`,
        filters: [{ name: filterName, extensions: [kind] }] }
      const result = owner ? await dialog.showSaveDialog(owner, dialogOptions) : await dialog.showSaveDialog(dialogOptions)
      return result.canceled || !result.filePath ? null : result.filePath
    },
    chooseCaptureDirectory: async () => {
      const scope = senderContext.getStore()
      const owner = resolveOwnerWindow(scope)
      if (scope !== undefined && !owner) return null
      const dialogOptions = {
        title: '选择录屏默认保存文件夹',
        properties: ['openDirectory', 'createDirectory'] as Array<'openDirectory' | 'createDirectory'>,
      }
      const result = owner ? await dialog.showOpenDialog(owner, dialogOptions) : await dialog.showOpenDialog(dialogOptions)
      return result.canceled || !result.filePaths?.[0] ? null : result.filePaths[0]
    },
    openExternal: url => shell.openExternal(url),
    notifyLive: event => {
      desktopNotifications.show({ title: '斗鱼开播提醒', body: `关注的直播间 ${event.room} 已开播` })
    },
    notifySavedRoomLive: event => {
      desktopNotifications.show({
        title: '收藏开播提醒',
        body: `${event.name}（${PLATFORM_LABEL[event.platform as PlatformId] ?? '其他平台'}）已开播`,
      })
    },
    createPipWindow: () => {
      const created = new BrowserWindow({ show: false, width: 480, height: 270, minWidth: 240, minHeight: 135,
        autoHideMenuBar: true, alwaysOnTop: !hiddenTestWindows, title: formatWindowTitle('pip', windowTitleTag),
        ...(hiddenTestWindows ? { skipTaskbar: true, focusable: false, fullscreenable: false } : {}),
        icon: join(__dirname, 'icon.png'),
        webPreferences: { preload: join(__dirname, 'preload.cjs'), sandbox: true, contextIsolation: true,
          nodeIntegration: false, webSecurity: true, backgroundThrottling: false, offscreen: hiddenTestWindows } })
      if (windowTitleTag) {
        setWindowTitleTag(created, windowTitleTag)
        created.on('page-title-updated', event => event.preventDefault())
      }
      pipWindow = created
      const contents = created.webContents
      if (hiddenTestWindows) { contents.setFrameRate(60); contents.startPainting() }
      contents.setAudioMuted(true)
      const unregister = handlers?.registerWindow(contents)
      const contextMenu = installContextMenu(contents, { window: created })
      const pipDocument = (url: string) => isAppOrigin(url) && ['/pip', '/pip/'].includes(new URL(url).pathname)
      installExternalNavigation(contents, url => shell.openExternal(url), pipDocument)
      contents.on('will-attach-webview', event => event.preventDefault())
      contents.on('render-process-gone', (_event, details) => backend?.pip.handleCrash(contents.id, details))
      created.on('focus', () => refreshRuntime())
      created.on('blur', () => refreshRuntime())
      created.on('closed', () => { contextMenu.dispose(); unregister?.(); if (pipWindow === created) pipWindow = null; refreshRuntime() })
      return { id: contents.id, load: () => created.loadURL('app://app/pip'), show: () => { if (!hiddenTestWindows && !created.isDestroyed()) created.show() },
        close: () => { if (!created.isDestroyed()) created.close() },
        resize: (width, height) => {
          if (created.isDestroyed()) return
          const { width: maxWidth, height: maxHeight } = screen.getDisplayMatching(created.getBounds()).workAreaSize
          created.setSize(
            Math.max(240, Math.min(width, Math.max(240, maxWidth))),
            Math.max(135, Math.min(height, Math.max(135, maxHeight))),
          )
        },
        onClosed: listener => { created.on('closed', listener); return () => created.removeListener('closed', listener) } }
    },
  })
  let trustedOnlineUpdateSource: ReturnType<typeof parseOnlineUpdateSource> = null
  let onlineUpdateFixture: string | undefined
  let onlineUpdateAutoCheck = false
  let onlineUpdateCheckIntervalMs: number | undefined
  let onlineUpdateFixtureOverrides: {
    installSupported?: boolean
    coreSupported?: boolean
    installDir?: string
    currentRuntimeFingerprint?: string | null
    activeCoreSlot?: CoreSlotId | null
    requireNsisRegistry?: boolean
  } | undefined
  try {
    trustedOnlineUpdateSource = parseOnlineUpdateSource(e2e ? null : onlineUpdateSource)
    if (!app.isPackaged && offlineE2e) {
      const fixture = join(process.env.STREAM_SYNC_DATA_DIR || userDataDir, 'online-update-fixture.json')
      const text = await readFile(fixture, 'utf8').catch(error => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
        throw error
      })
      if (text) {
        if (text.length > 96 * 1_048_576) throw new Error('Large online update fixture')
        const parsed = JSON.parse(text) as {
          source?: unknown
          autoCheck?: unknown
          checkIntervalMs?: unknown
          installSupported?: unknown
          coreSupported?: unknown
          installDir?: unknown
          currentRuntimeFingerprint?: unknown
          activeCoreSlot?: unknown
          requireNsisRegistry?: unknown
        }
        trustedOnlineUpdateSource = parseOnlineUpdateSource(parsed.source)
        onlineUpdateFixture = fixture
        onlineUpdateAutoCheck = parsed.autoCheck === true
        if (typeof parsed.checkIntervalMs === 'number' && Number.isSafeInteger(parsed.checkIntervalMs)
          && parsed.checkIntervalMs >= 50 && parsed.checkIntervalMs <= PERIODIC_UPDATE_CHECK_INTERVAL_MS) {
          onlineUpdateCheckIntervalMs = parsed.checkIntervalMs
        }
        onlineUpdateFixtureOverrides = {
          ...(typeof parsed.installSupported === 'boolean' ? { installSupported: parsed.installSupported } : {}),
          ...(typeof parsed.coreSupported === 'boolean' ? { coreSupported: parsed.coreSupported } : {}),
          ...(typeof parsed.installDir === 'string' && parsed.installDir.trim() ? { installDir: parsed.installDir } : {}),
          ...(typeof parsed.currentRuntimeFingerprint === 'string' || parsed.currentRuntimeFingerprint === null
            ? { currentRuntimeFingerprint: parsed.currentRuntimeFingerprint } : {}),
          ...(parsed.activeCoreSlot === 'a' || parsed.activeCoreSlot === 'b' ? { activeCoreSlot: parsed.activeCoreSlot } : {}),
          ...(typeof parsed.requireNsisRegistry === 'boolean' ? { requireNsisRegistry: parsed.requireNsisRegistry } : {}),
        }
      }
    }
  } catch { console.error('签名在线更新来源无效, 将停用在线更新.'); trustedOnlineUpdateSource = null }
  const nativeInstallSupported = supportsApplicationInstall({ packaged: app.isPackaged, platform: process.platform, arch: process.arch, executable: process.execPath })
  const coreInstallDir = onlineUpdateFixtureOverrides?.installDir
    ?? coreBoot?.installDir
    ?? (nativeInstallSupported ? dirname(process.execPath) : undefined)
  const currentRuntimeFingerprint = onlineUpdateFixtureOverrides?.currentRuntimeFingerprint !== undefined
    ? onlineUpdateFixtureOverrides.currentRuntimeFingerprint
    : (coreInstallDir ? readInstalledRuntimeFingerprintSync(coreInstallDir, process.versions.electron) : null)
  const nativeCoreSupported = Boolean(
    nativeInstallSupported
    && coreBoot
    && coreInstallDir
    && currentRuntimeFingerprint
    && canPerformCoreSlotUpdateSync(coreInstallDir),
  )
  const onlineUpdates = new OnlineUpdateService({ userDataDir, source: trustedOnlineUpdateSource,
    currentAppVersion: appPackage.version,
    installSupported: onlineUpdateFixtureOverrides?.installSupported ?? nativeInstallSupported,
    installDir: coreInstallDir,
    coreSupported: onlineUpdateFixtureOverrides?.coreSupported ?? nativeCoreSupported,
    currentRuntimeFingerprint,
    activeCoreSlot: onlineUpdateFixtureOverrides?.activeCoreSlot ?? coreBoot?.activeSlot ?? null,
    ...(onlineUpdateFixtureOverrides?.requireNsisRegistry !== undefined ? { requireNsisRegistry: onlineUpdateFixtureOverrides.requireNsisRegistry } : {}),
    ...(onlineUpdateFixture ? { resolve: async () => ['93.184.216.34'], request: (async input => {
      const text = await readFile(onlineUpdateFixture!, 'utf8')
      if (text.length > 96 * 1_048_576) throw new Error('Large online update fixture')
      const fixture = JSON.parse(text) as { responses: Record<string, string>; statuses?: Record<string, number>; fail?: boolean }
      const url = input instanceof Request ? input.url : String(input)
      if (fixture.fail) throw new Error('Offline online update fixture unavailable')
      if (typeof fixture.statuses?.[url] === 'number') {
        return new Response(null, { status: fixture.statuses[url] })
      }
      if (typeof fixture.responses?.[url] !== 'string') {
        if (url.endsWith('/manifest-v2.txt')) return new Response(null, { status: 404 })
        throw new Error('Offline online update fixture unavailable')
      }
      return new Response(Buffer.from(fixture.responses[url], 'base64'), { headers: { 'content-type': 'application/octet-stream' } })
    }) as typeof fetch } : {}),
  })
  const features = backend?.api ?? new FeatureApi()
  publishHuyaAccount = event => features.publish({ topic: 'huya-account', data: event })
  const peerSync = new PeerSyncService({
    appVersion: appPackage.version,
    offlineE2e,
    network: () => network.context(),
    onEvent: data => features.publish({ topic: 'peer-sync', data }),
  })
  features.register({
    peerSyncConnect: () => peerSync.connect(),
    peerSyncSend: args => peerSync.send(args),
    peerSyncDisconnect: () => peerSync.disconnect(),
    peerSyncStatus: () => peerSync.status(),
  })
  const publishOnlineUpdate = () => features.publish({ topic: 'online-update', data: onlineUpdates.state() })
  const releaseOnlineUpdate = onlineUpdates.subscribe(publishOnlineUpdate)
  const isReadyPromptWindow = (candidate: BrowserWindow | null): candidate is BrowserWindow =>
    isValidAppWindow(candidate)
    && !navigatingWindows.has(candidate.webContents.id)
    && loadedPrimaryWindows.has(candidate.webContents.id)
    && !candidate.webContents.isLoadingMainFrame()
    && (candidate !== playerWindow || windowMode === 'single' || workspace.isPlayerPresented())
  const isCoreVerificationPending = (): boolean => {
    if (!coreBoot || coreBoot.phase !== 'verifying') return false
    if (coreBoot.isVerificationOwner) return true
    const live = readCoreSlotStateSync(coreBoot.installDir)
    if (live?.phase === 'committed') {
      coreBoot.phase = 'committed'
      return false
    }
    return true
  }
  const onlineUpdateScheduler = new OnlineUpdateScheduler({
    getState: () => onlineUpdates.state(),
    check: () => onlineUpdates.check(),
    canCheck: () => !quitting && exitCoordinator.canBegin() && !isCoreVerificationPending(),
    notify: state => {
      const preferred = activePrimaryWindow()
      const candidates = preferred ? [preferred, ...primaryWindows().filter(win => win !== preferred)] : primaryWindows()
      const ready = candidates.filter(isReadyPromptWindow)
      const owner = ready.find(win => !win.isMinimized() && win.isVisible()) ?? ready[0] ?? null
      if (!owner) return false
      owner.webContents.send('stream-syncer:features', { topic: 'startup-update', data: state })
      return true
    },
    onError: error => crashLogger.warn('startup-update-prompt-failed', error),
    intervalMs: onlineUpdateCheckIntervalMs ?? PERIODIC_UPDATE_CHECK_INTERVAL_MS,
  })
  const checkStartupUpdate = () => onlineUpdateScheduler.checkNow({ forcePrompt: true })
  const confirmUpdate = async (title: string, detail: string) => {
    const owner = resolveOwnerWindow(senderContext.getStore())
    if (!owner || owner.isDestroyed()) return false
    const result = await dialog.showMessageBox(owner, { type: 'question', title, message: title, detail,
      buttons: ['继续', '取消'], defaultId: 1, cancelId: 1, noLink: true })
    return result.response === 0
  }
  features.register(createOnlineUpdateHandlers({ service: onlineUpdates,
    isPrimary: id => workspace.isPrimarySender(id),
    apply: async () => {
      if (!exitCoordinator.reserve()) return false
      let committed = false
      try {
        const mode = onlineUpdates.applyMode()
        if (mode === 'core') {
          const outcome = await onlineUpdates.prepareAndSwitchCoreSlot()
          if (!outcome.ok) {
            crashLogger.warn('core-update-switch-rejected', undefined, {
              busy: outcome.busy ?? false,
              fallbackToFull: outcome.fallbackToFull,
              message: outcome.message,
            })
            return false
          }
          crashLogger.info('core-update-switched', {
            txId: outcome.txId,
            targetSlot: outcome.targetSlot,
            version: outcome.version,
          })
          committed = exitCoordinator.commit({ kind: 'relaunch', reason: 'core-update' }, () => app.quit())
          return committed
        }
        if (!await confirmUpdate('安装完整应用更新', '将结束播放、退出应用并打开安装向导。是否继续？')) return false
        const file = await onlineUpdates.installerPath()
        committed = exitCoordinator.commit({
          kind: 'installer',
          userDataDir,
          file,
          verifyBeforeLaunch: () => onlineUpdates.verifyInstallerStillAuthorizedSync(file),
          ...(coreInstallDir ? { runWithInstallLock: <T>(fn: () => T) => withInstallMutex(coreInstallDir, fn) } : {}),
        }, () => app.quit())
        return committed
      } finally {
        if (!committed) exitCoordinator.release()
      }
    },
  }))
  if (backend) platformRooms = registerPlatformRoomFeatures({
    api: backend.api, relay, proxy, source: role => acquisition.describe(role), enabled: !offlineE2e,
    platformHost,
    network: platform => network.context(platform),
    openExternal: async url => { if (!offlineE2e) await shell.openExternal(url) },
    bilibiliCookieHeader,
    bilibiliAccount: async () => {
      const generation = bilibiliLoginGeneration
      if (logins.loginInProgress('bilibili')) return null
      const { bilibili } = await logins.loginStatus()
      return bilibili.loggedIn && generation === bilibiliLoginGeneration && !logins.loginInProgress('bilibili') ? `bilibili-${generation}` : null
    },
  })
  const releasePlatformSources = acquisition.subscribe(state => {
    if ((state.role === 'official' || state.role === 'commentary') && ['starting', 'stopped', 'failed'].includes(state.state)) {
      platformRooms?.sourceChanged(state.role)
    }
  })
  const hardwareAcceleration = startupGuard
    ? createHardwareAccelerationService({
      guard: startupGuard,
      isPrimary: id => workspace.isPrimarySender(id),
      canRestart: () => !quitting && exitCoordinator.canBegin(),
      scheduleRestart: () => {
        if (!exitCoordinator.commit({ kind: 'relaunch', reason: 'hardware-acceleration-recovery' }, () => app.quit())) {
          throw new HardwareAccelerationError('busy', '应用正在退出或重启，请稍候')
        }
      },
      onRecovered: ({ restart, state }) => {
        crashLogger.info('hardware-acceleration-recovery-requested', {
          restart,
          recoveryPending: state.recoveryPending,
          forcedByCommandLine: state.forcedByCommandLine,
        })
      },
    })
    : undefined
  const startupHwDisabled = startupGuard ? !startupGuard.hardwareAccelerationState().enabled : false
  const effectiveDecoderPreferences = {
    get: () => effectiveDecoderPreferenceState(decoderPreferences.get(), startupHwDisabled),
    set: async (mode: Parameters<DecoderPreferences['set']>[0]) =>
      effectiveDecoderPreferenceState(await decoderPreferences.set(mode), startupHwDisabled),
  }
  features.register(createFeedbackHandlers({
    isPrimary: id => workspace.isPrimarySender(id),
    app: {
      version: appPackage.version,
      electron: process.versions.electron,
      node: process.versions.node,
      platform: process.platform === 'win32' || process.platform === 'darwin' || process.platform === 'linux' ? process.platform : 'unknown',
      arch: ['x64', 'arm64', 'ia32', 'arm'].includes(process.arch) ? process.arch as 'x64' | 'arm64' | 'ia32' | 'arm' : 'unknown',
      packaged: app.isPackaged,
    },
    userDataDir,
    diagnostics,
    decoderPreferences: () => effectiveDecoderPreferences.get(),
    hardwareAcceleration: hardwareAcceleration ? () => hardwareAcceleration.get() : undefined,
    networkPreferences: () => preferences.get(),
    loginStatus: () => playbackLogins.loginStatus(),
    openExternal: url => shell.openExternal(url),
    skipExternal: offlineE2e,
    showItemInFolder: target => shell.showItemInFolder(target),
    openPath: target => shell.openPath(target),
  }))
  features.register('restartApplication', createRestartApplicationHandler({
    isPrimary: id => workspace.isPrimarySender(id),
    isQuitting: () => quitting,
    hasActiveCapture: () => Boolean(backend?.capture.hasActiveWork()),
    exitCoordinator,
    quit: () => app.quit(),
    onRequested: () => {
      backend?.capture.beginShutdown()
      crashLogger.info('user-application-restart-requested', { reason: 'decoder-preferences' })
    },
  }))
  const douyuPluginBridge = new DouyuPluginBridge({
    userDataDir,
    proxy,
    accounts: douyuAccounts,
    tasks: douyuTasks,
    sender: douyuMessageSender,
    insightsGateway: backend.insightsGateway,
    insights: backend.insights,
    resolveRoom: roomResolver.resolve,
    platformHost,
    builtinPlatformsEnabled,
    emitHostEvent: (topic, data) => pluginManager?.emitHostEvent(topic, data),
    offlineFailClosed: offlineE2e,
    ...(offlineE2e ? {
      offlineNetHandler: async (input, signal) => {
        if (signal.aborted) throw new DOMException('Fixture request cancelled', 'AbortError')
        const fixtureEnabled = !app.isPackaged && douyuToolsFixture && renewalFixture !== null
        if (!fixtureEnabled) {
          // Fall through to Main's `safeFetch` / `globalThis.fetch` (which hosts offline HTTP fixtures
          // or blocks real egress via the offline E2E fetch guard).
          return null
        }
        const parsed = new URL(input.url)
        if (parsed.pathname === '/member/cp/getFansBadgeList') {
          return {
            status: 200,
            ok: true,
            url: input.url,
            headers: { 'content-type': 'text/html; charset=utf-8' },
            bodyText: '<table class="fans-badge-list"><tbody><tr data-fans-room="6979222"><td>测试粉丝牌</td></tr><tr data-fans-room="288016"><td>测试粉丝牌</td></tr></tbody></table>',
            dispatched: true,
          }
        }
        if (parsed.pathname === '/japi/prop/backpack/web/v5') {
          const expiresSoonSec = Math.floor(Date.now() / 1000) + 3600
          const list = [
            ...(renewalFixture!.stock
              ? [{
                  id: 268,
                  name: '离线测试荧光棒',
                  count: renewalFixture!.stock,
                  met: expiresSoonSec,
                  expiry: 1,
                  propType: 2,
                  isClick: 1,
                  isValuable: 0,
                  priceType: 2,
                  price: 10,
                  intimate: 1,
                  picUrlPrefix: 'https://gfs-op.douyucdn.cn/dygift',
                  propPic: [
                    { type: 'image/webp', src: '/1705/glowstick.png/fmtwebp_rs144' },
                    { type: 'image/png', src: '/1705/glowstick.png/rs144' },
                  ],
                  sendPic: '/1705/glowstick.png',
                  batchInfo: { '1': { batchNum: 1 }, '10': { batchNum: 10 } },
                }]
              : []),
            {
              id: 777,
              name: '离线办卡道具',
              count: 2,
              met: -1,
              propType: 1,
              isClick: 1,
              isValuable: 1,
              price: 600,
              priceType: 'YUCHI',
              intimate: 60,
              picUrlPrefix: 'https://gfs-op.douyucdn.cn/dygift',
              propPic: [
                { type: 'image/png', src: '/1705/card.png' },
              ],
              batchInfo: { '1': { batchNum: 1 } },
            },
          ]
          return {
            status: 200,
            ok: true,
            url: input.url,
            headers: { 'content-type': 'application/json; charset=utf-8' },
            bodyText: JSON.stringify({ error: 0, data: { list } }),
            dispatched: true,
          }
        }
        if (parsed.pathname === '/api/gift/v5/web/list') {
          const extraStoreGifts = Array.from({ length: 21 }, (_, idx) => ({
            id: 20100 + idx,
            name: `离线商店礼物${idx + 1}`,
            picUrlPrefix: 'https://gfs-op.douyucdn.cn/dygift',
            basicInfo: {
              giftType: 0,
              guardLevel: 0,
              giftPic: [{ type: 'image/png', src: `/store/gift-${20100 + idx}.png` }],
            },
            priceInfo: { priceType: 'YUCHI', price: 100 * (idx + 1) },
            donateStatus: 1,
            defaultSkinId: 0,
            fansLevel: 0,
            countLimit: 100,
            isBatchLimited: 0,
            startTime: 0,
            endTime: 0,
          }))
          return {
            status: 200,
            ok: true,
            url: input.url,
            headers: { 'content-type': 'application/json; charset=utf-8' },
            bodyText: JSON.stringify({
              error: 0,
              data: {
                onceLimit: 500000,
                giftList: [
                  {
                    id: 20001,
                    name: '赞',
                    picUrlPrefix: 'https://gfs-op.douyucdn.cn/dygift',
                    basicInfo: { giftType: 0, guardLevel: 0, giftPic: [{ type: 'image/png', src: '/store/like.png' }] },
                    priceInfo: { priceType: 'YUWAN', price: 100 },
                    donateStatus: 1,
                    defaultSkinId: 0,
                    fansLevel: 0,
                    countLimit: 100,
                    isBatchLimited: 1,
                    batchInfoFlag: 1,
                    batchInfo: { '1': { batchNum: 1 }, '10': { batchNum: 10 } },
                    startTime: 0,
                    endTime: 0,
                  },
                  {
                    id: 20002,
                    name: '办卡',
                    picUrlPrefix: 'https://gfs-op.douyucdn.cn/dygift',
                    basicInfo: { giftType: 0, guardLevel: 0, giftPic: [{ type: 'image/png', src: '/store/card.png' }] },
                    priceInfo: { priceType: 'YUCHI', price: 600 },
                    donateStatus: 1,
                    defaultSkinId: 9,
                    fansLevel: 0,
                    countLimit: 100,
                    isBatchLimited: 0,
                    startTime: 0,
                    endTime: 0,
                  },
                  {
                    id: 20003,
                    name: '飞机',
                    picUrlPrefix: 'https://gfs-op.douyucdn.cn/dygift',
                    basicInfo: { giftType: 0, guardLevel: 0, giftPic: [{ type: 'image/png', src: '/store/plane.png' }] },
                    priceInfo: { priceType: 'YUCHI', price: 10000 },
                    donateStatus: 1,
                    defaultSkinId: 0,
                    fansLevel: 0,
                    countLimit: 10,
                    isBatchLimited: 0,
                    startTime: 0,
                    endTime: 0,
                  },
                  ...extraStoreGifts,
                ],
              },
            }),
            dispatched: true,
          }
        }
        if (parsed.pathname === '/japi/prop/donate/mainsite/v5' && input.method === 'POST') {
          const params = new URLSearchParams(typeof input.body === 'string' ? input.body : '')
          const propId = params.get('propId') ?? ''
          const quantity = Number(params.get('propCount') ?? '0')
          const room = params.get('roomId') ?? ''
          if (!Number.isSafeInteger(quantity) || quantity < 1 || renewalFixture!.stock < quantity) {
            return {
              status: 200,
              ok: true,
              url: input.url,
              headers: { 'content-type': 'application/json; charset=utf-8' },
              bodyText: JSON.stringify({ error: 1, msg: '离线库存不足' }),
              dispatched: true,
            }
          }
          if (renewalDonationsFixture.length >= 64) throw new Error('Fixture donation limit reached')
          renewalDonationsFixture.push({ accountId: input.douyuAccountId ?? '', room, propId, quantity })
          renewalFixture!.stock -= quantity
          if (renewalFixture!.outcome === 'unknown') {
            return {
              status: 200,
              ok: true,
              url: input.url,
              headers: { 'content-type': 'application/json; charset=utf-8' },
              bodyText: JSON.stringify({ error: 0, data: {} }),
              dispatched: true,
            }
          }
          return {
            status: 200,
            ok: true,
            url: input.url,
            headers: { 'content-type': 'application/json; charset=utf-8' },
            bodyText: JSON.stringify({ error: 0, data: { usedProp: { id: Number(propId), propType: propId === '268' ? 2 : 1 }, list: [], messages: [] } }),
            dispatched: true,
          }
        }
        throw new Error(`未覆盖的离线插件网络请求: ${parsed.pathname}`)
      },
      offlineBalanceHandler: async (accountId) => {
        if (app.isPackaged || !douyuToolsFixture || renewalFixture === null) return null
        const header = await douyuAccounts?.cookieHeader(accountId, 'https://www.douyu.com/')
        const uidMatch = header?.match(/(?:^|;\s*)acf_uid=([^;\s]+)/)
        return {
          uid: uidMatch?.[1] ?? '1',
          checkedAt: Date.now(),
          balances: { YUCHI: 1850, YUWAN: 3420 },
        }
      },
    } : {}),
  })
  pluginNetworkBridge.setDouyuBridge(douyuPluginBridge)
  pluginSocketBridge.setDouyuBridge(douyuPluginBridge)
  pluginManager = new PluginManager({
    userDataDir,
    workerEntryPath: join(__dirname, 'plugin-worker.cjs'),
    bundledPluginsDir,
    ...(coreBoot ? {
      coreBootContext: {
        phase: coreBoot.phase,
        version: coreBoot.version,
        activeSlot: coreBoot.activeSlot,
      },
    } : {}),
    safeMode: initialPluginSafeMode,
    safeModeReason: initialPluginSafeMode ? '已通过 --safe-mode 参数启动插件安全模式' : undefined,
    builtinPlatformsEnabled,
    platformHost,
    douyuBridge: douyuPluginBridge,
    networkBridge: pluginNetworkBridge,
    socketBridge: pluginSocketBridge,
    authBridge: pluginAuthBridge,
    toolsBridge: pluginToolsBridge,
    onStateChanged: snapshot => features.publish({ topic: 'plugins-state', data: snapshot }),
    onPluginEvent: event => features.publish({ topic: 'plugin-event', data: event }),
    ...(testDiagnostics.enabled ? {
      onDiagnostic: event => testDiagnostics.record(event.kind === 'rpc-error' ? 'plugin-rpc-error' : 'plugin-log', { ...event }),
    } : {}),
  })
  let pendingPluginInstall: {
    preview: PluginPackagePreview
    sha256?: string
    expectedTarget?: PluginInstallTargetExpectation
  } | null = null
  let pendingInstallOwnerWindowId: number | null = null
  let pendingPluginInstallRevision = 0
  let confirmingPluginInstallId: string | null = null
  const resolvePendingInstallOwnerId = (): number | null => {
    if (pendingInstallOwnerWindowId !== null) {
      const existingOwner = primaryWindowById(pendingInstallOwnerWindowId)
      if (existingOwner && !existingOwner.isDestroyed()) return pendingInstallOwnerWindowId
      pendingInstallOwnerWindowId = null
    }
    const primary = activePrimaryWindow()
    if (primary && !primary.isDestroyed()) {
      pendingInstallOwnerWindowId = primary.webContents.id
      return pendingInstallOwnerWindowId
    }
    return null
  }
  const isPendingInstallOwner = (senderId?: number): boolean => {
    if (senderId === undefined) return true
    const ownerId = resolvePendingInstallOwnerId()
    return ownerId !== null && ownerId === senderId
  }
  const publishPendingPluginInstall = (): void => {
    pendingPluginInstallRevision += 1
    features.publish({
      topic: 'plugin-install-prompt',
      data: { revision: pendingPluginInstallRevision, requestId: pendingPluginInstall?.preview.requestId ?? null },
    })
  }
  const promoteNextQueuedPluginFile = (): void => {
    if (!pluginManager || pendingPluginInstall || confirmingPluginInstallId) return
    const next = queuedExternalPluginFiles.shift()
    if (!next) return
    pendingPluginInstall = pluginManager.inspectPackageFile(next.filePath)
    const preferredOwner = next.ownerWindowId !== null ? primaryWindowById(next.ownerWindowId) : null
    pendingInstallOwnerWindowId = preferredOwner && !preferredOwner.isDestroyed()
      ? preferredOwner.webContents.id
      : (activePrimaryWindow()?.webContents.id ?? null)
    publishPendingPluginInstall()
  }
  handleExternalPluginFile = (filePath: string): void => {
    const normalized = normalizePluginPackageInput(filePath)
    if (!pluginManager || !normalized) return
    if (pendingPluginInstall || confirmingPluginInstallId) {
      // Queue incoming `.fy` launches instead of swapping an open confirmation modal in-place.
      if (!pendingPluginInstall || !sameFsPath(pendingPluginInstall.preview.filePath, normalized)) {
        enqueueExternalPluginFilePath(normalized)
      }
      return
    }
    pendingPluginInstall = pluginManager.inspectPackageFile(normalized)
    pendingInstallOwnerWindowId = activePrimaryWindow()?.webContents.id ?? null
    publishPendingPluginInstall()
  }

  features.register(createPluginHandlers({
    manager: pluginManager,
    choosePackageFile: async () => {
      const owner = resolveOwnerWindow(senderContext.getStore())
      const options = {
        title: '选择插件包 (.fy / .zip)',
        properties: ['openFile'] as Array<'openFile'>,
        filters: [{ name: 'Fy1Sync 插件包', extensions: ['fy', 'zip'] }],
      }
      const result = owner ? await dialog.showOpenDialog(owner, options) : await dialog.showOpenDialog(options)
      return result.canceled || !result.filePaths?.[0] ? null : result.filePaths[0]
    },
    chooseDevDirectory: async () => {
      const owner = resolveOwnerWindow(senderContext.getStore())
      const options = {
        title: '选择本地插件开发目录（需包含 plugin.json）',
        properties: ['openDirectory'] as Array<'openDirectory'>,
      }
      const result = owner ? await dialog.showOpenDialog(owner, options) : await dialog.showOpenDialog(options)
      return result.canceled || !result.filePaths?.[0] ? null : result.filePaths[0]
    },
    openPluginPackagePrompt: (filePath, senderId) => {
      if (senderId !== undefined && !primaryWindowById(senderId)) {
        throw new PluginManagerError('invalid-arguments', '仅主窗口支持拖入安装插件包')
      }
      const normalized = normalizePluginPackageInput(filePath, { allowZip: true })
      if (!normalized) {
        throw new PluginManagerError('invalid-archive', '仅支持拖入 .fy 或 .zip 格式的插件包')
      }
      if (pendingPluginInstall || confirmingPluginInstallId) {
        if (pendingPluginInstall && sameFsPath(pendingPluginInstall.preview.filePath, normalized)) {
          return { status: 'duplicate' as const }
        }
        const queued = enqueueExternalPluginFilePath(normalized, { allowZip: true, ownerWindowId: senderId ?? null })
        if (queued === 'full') {
          throw new PluginManagerError('busy', '待确认的插件包数量已达上限，请先处理当前安装弹窗')
        }
        return { status: queued === 'duplicate' ? 'duplicate' as const : 'queued' as const }
      }
      pendingPluginInstall = pluginManager!.inspectPackageFile(normalized)
      pendingInstallOwnerWindowId = senderId ?? activePrimaryWindow()?.webContents.id ?? null
      publishPendingPluginInstall()
      return { status: 'opened' as const }
    },
    getPendingPluginInstall: (senderId) => {
      if (!pendingPluginInstall) return null
      if (!isPendingInstallOwner(senderId)) return null
      return pendingPluginInstall.preview
    },
    confirmPendingPluginInstall: async (requestId, senderId) => {
      if (!isPendingInstallOwner(senderId)) {
        throw new PluginManagerError('stale-plan', '请在当前显示安装确认弹窗的窗口中确认安装')
      }
      const current = pendingPluginInstall
      if (!current || current.preview.requestId !== requestId) {
        throw new PluginManagerError('stale-plan', '该插件安装确认已失效，请重新双击 .fy 文件打开')
      }
      if (!current.preview.valid || !current.sha256) {
        throw new PluginManagerError('invalid-archive', current.preview.error ?? '插件包格式无效，无法安装')
      }
      if (confirmingPluginInstallId) {
        throw new PluginManagerError('busy', '正在安装插件，请稍候')
      }
      confirmingPluginInstallId = requestId
      let succeeded = false
      try {
        const plugin = await pluginManager!.installPackageFromVerifiedFile(
          current.preview.filePath,
          current.sha256,
          current.expectedTarget,
        )
        succeeded = true
        if (pendingPluginInstall?.preview.requestId === requestId) {
          pendingPluginInstall = null
          pendingInstallOwnerWindowId = null
        }
        return { status: 'installed' as const, plugin }
      } finally {
        if (confirmingPluginInstallId === requestId) confirmingPluginInstallId = null
        if (succeeded) {
          if (queuedExternalPluginFiles.length > 0) promoteNextQueuedPluginFile()
          else publishPendingPluginInstall()
        }
      }
    },
    dismissPendingPluginInstall: (requestId, senderId) => {
      if (!isPendingInstallOwner(senderId)) return { cleared: false }
      if (confirmingPluginInstallId === requestId) return { cleared: false }
      if (!pendingPluginInstall || pendingPluginInstall.preview.requestId !== requestId) {
        return { cleared: false }
      }
      pendingPluginInstall = null
      pendingInstallOwnerWindowId = null
      if (queuedExternalPluginFiles.length > 0) promoteNextQueuedPluginFile()
      else publishPendingPluginInstall()
      return { cleared: true }
    },
    exitSafeModeAndRestart: async () => {
      if (quitting || !exitCoordinator.commit({ kind: 'relaunch', reason: 'plugin-safe-mode-exit' }, () => app.quit())) {
        return { restarting: false }
      }
      return { restarting: true }
    },
    getPlatformCatalog: () => platformHost.getPlatformCatalog(),
    classifyMediaInput: input => platformHost.classifyMediaInput(input),
  }))
  // Wait for bundled static manifest catalog seeding (0 lazy workers forked) BEFORE releasing
  // SavedRoomsMonitor, window restore, or IPC callers, then start eager plugins in background.
  // If seeding fails, keep app startup alive while platformHost stays `'failed'` (fail-closed).
  try {
    await pluginManager.prepareStaticCatalog()
  } catch (error) {
    crashLogger.error('plugin-static-catalog-prepare-failed', error)
  }
  if (platformHost.isCatalogPrepared()) {
    void pluginManager.start().catch(error => {
      crashLogger.error('plugin-manager-start-failed', error)
    })
  }
  promoteNextQueuedPluginFile()
  const service = createDesktopService({
    dataDir: process.env.STREAM_SYNC_DATA_DIR || userDataDir, proxy, relay, resolveDouyuRoom: roomResolver.resolve, resolveHuyaRoom,
    registerMedia: (url, access, headers) => media.register(url, headers, undefined, access), acquisition, decoderPreferences: effectiveDecoderPreferences, hardwareAcceleration, networkPreferences: preferences, tools, diagnostics, douyuAccounts, douyuTasks,
    features, douyinMessages, huyaMessages, bilibiliMessages, platformHost, builtinPlatformsEnabled,
  })
  session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) => {
    callback(allowsAppPermission(permission, {
      trustedWindow: isTrustedAppContents(contents)
        || (isSecondaryPopoutContents(contents) && permission === 'fullscreen')
        || (isChatPopoutContents(contents) && permission === 'clipboard-sanitized-write'),
      documentUrl: contents.isDestroyed() ? '' : contents.mainFrame.url,
      requestingUrl: details.requestingUrl, isMainFrame: details.isMainFrame,
    }))
  })
  session.defaultSession.setPermissionCheckHandler((contents, permission, requestingOrigin, details) => {
    return allowsAppPermission(permission, {
      trustedWindow: isTrustedAppContents(contents)
        || (isSecondaryPopoutContents(contents) && permission === 'fullscreen')
        || (isChatPopoutContents(contents) && permission === 'clipboard-sanitized-write'),
      documentUrl: !contents || contents.isDestroyed() ? '' : contents.mainFrame.url,
      requestingUrl: details.requestingUrl, requestingOrigin, isMainFrame: details.isMainFrame,
    })
  })
  protocol.handle('app', async (request) => {
    try {
      if (!isAppOrigin(request.url)) return new Response(null, { status: 403 })
      const url = new URL(request.url)
      let response: Response | null
      if (url.pathname.startsWith('/media/')) response = await media.handle(request)
      else if (url.pathname.startsWith('/buffer/')) response = await buffer.handle(request)
      else if (url.pathname.startsWith('/plugins/')) response = pluginManager?.handleAssetRequest(request) ?? new Response(null, { status: 404 })
      else if (url.pathname.startsWith('/team-logo/')) response = teamLogoResponse(request, userDataDir, bundledLogoDir)
      else if (url.pathname.startsWith('/room-image/')) response = backend?.roomImages.response(request) ?? new Response(null, { status: 404 })
      else if (url.pathname.startsWith('/search-image/')) response = (offlineE2e && !offlineFixtureRouter?.hasTransportLayer()) ? new Response(null, { status: 404 }) : await (backend?.searchImages.response(request) ?? new Response(null, { status: 404 }))
      else if (url.pathname === '/bilibili-emote') response = offlineE2e ? new Response(null, { status: 404 }) : await bilibiliEmoteResponse(request)
      else if (url.pathname === '/gift-icon') response = await giftIcons.response(request)
      else if (['/pip', '/pip/', '/start', '/start/', '/player', '/player/', SECONDARY_POPOUT_PATH, `${SECONDARY_POPOUT_PATH}/`, CHAT_POPOUT_PATH, `${CHAT_POPOUT_PATH}/`].includes(url.pathname)
        || (DEBUG_BUILD && url.pathname === '/audio-monitor')) {
        response = await serveStatic(new Request(APP_URL, { method: request.method }), { root: clientDir })
      }
      else response = await serveStatic(request, { root: clientDir })
      if (!response) response = url.pathname === '/' ? missingClientResponse(clientDir) : new Response(null, { status: 404 })
      if (testDiagnostics.enabled && response.status >= 400
        && (url.pathname === '/gift-icon' || url.pathname === '/bilibili-emote'
          || url.pathname.startsWith('/search-image/') || url.pathname.startsWith('/room-image/') || url.pathname.startsWith('/plugins/'))) {
        const targetHost = url.pathname === '/gift-icon' ? extractDiagnosticHost(url.searchParams.get('url')) : null
        testDiagnostics.record('app-protocol-error', {
          route: url.pathname.split('/').slice(0, 2).join('/'),
          status: response.status,
          ...(targetHost ? { targetHost } : {}),
        })
      }
      response.headers.set('Content-Security-Policy', CONTENT_SECURITY_POLICY)
      response.headers.set('X-Content-Type-Options', 'nosniff')
      if (response.headers.get('content-type')?.startsWith('text/html')) response.headers.set('Cache-Control', 'no-store')
      return response
    } catch { return new Response('资源读取失败', { status: 500 }) }
  })
  let bootCompleted = false
  mainBootCompleted = false
  sandboxInitCrashDetected = false
  let healthyBootTimer: ReturnType<typeof setTimeout> | undefined
  let onlineUpdateBootTimer: ReturnType<typeof setTimeout> | undefined
  const windowRecoveries = new Map<number, Promise<void>>()
  const retriedBundledWindows = new Set<number>()
  let sharedRecoveryPrep: Promise<void> | null = null
  const recoverRenderer = (target: WebContents, targetUrl: string): Promise<void> | null => {
    if (target.isDestroyed()) return null
    const existing = windowRecoveries.get(target.id)
    if (existing) return existing
    if (retriedBundledWindows.has(target.id)) return null
    retriedBundledWindows.add(target.id)
    crashLogger.warn('bundled-frontend-cache-clear-retry')
    const prep = sharedRecoveryPrep ??= (async () => {
      await session.defaultSession.clearCache().catch(() => {})
      purgeTransientChromiumCaches(userDataDir, ['Code Cache', 'Cache'])
    })().finally(() => { sharedRecoveryPrep = null })
    const attempt = (async () => {
      await prep
      if (!target.isDestroyed()) await target.loadURL(targetUrl)
    })()
    windowRecoveries.set(target.id, attempt)
    void attempt.catch(error => {
      crashLogger.error('frontend-recovery-load-failed', error)
      console.error('界面恢复加载失败, 请重新启动应用.')
    }).finally(() => {
      if (windowRecoveries.get(target.id) === attempt) windowRecoveries.delete(target.id)
    })
    return attempt
  }
  const syncPlayerBackgroundThrottling = () => {
    if (!playerWindow || playerWindow.isDestroyed() || playerWindow.webContents.isDestroyed()) return
    const pipState = backend?.pip.state()
    const pipLowPower = pipState?.phase === 'ready' && pipState.options.lowPower
    const secondaryPopoutActive = activeSecondaryPopout !== null && activeSecondaryPopout.currentWindow() !== null
    const chatPopoutActive = activeChatPopout !== null && activeChatPopout.currentWindow() !== null
    playerWindow.webContents.backgroundThrottling = Boolean(pipLowPower && !secondaryPopoutActive && !chatPopoutActive)
  }
  const applyPipPresentation = (state: ReturnType<NonNullable<typeof backend>['pip']['state']>) => {
    if (playerWindow && !playerWindow.isDestroyed() && !playerWindow.webContents.isDestroyed()) {
      playerWindow.webContents.setAudioMuted(state.audioOwner === 'pip')
      syncPlayerBackgroundThrottling()
    }
    if (pipWindow && !pipWindow.isDestroyed() && !pipWindow.webContents.isDestroyed()) {
      pipWindow.webContents.setAudioMuted(state.audioOwner !== 'pip')
    }
  }
  const releasePipPresentation = backend?.pip.subscribe(applyPipPresentation)
  const isLocked = (): boolean => {
    try { return powerMonitor.getSystemIdleState(1) === 'locked' } catch { return true }
  }
  const runtime: DouyuRuntimeState = { foreground: false, locked: isLocked(), suspended: false }
  const refreshRuntime = () => {
    const popoutWindow = activeSecondaryPopout?.currentWindow() ?? null
    const chatPopoutWindow = activeChatPopout?.currentWindow() ?? null
    runtime.foreground = primaryWindows().some(win => win.isFocused() && !win.isMinimized())
      || (!!pipWindow && !pipWindow.isDestroyed() && pipWindow.isFocused() && !pipWindow.isMinimized())
      || (!!popoutWindow && !popoutWindow.isDestroyed() && popoutWindow.isFocused() && !popoutWindow.isMinimized())
      || (!!chatPopoutWindow && !chatPopoutWindow.isDestroyed() && chatPopoutWindow.isFocused() && !chatPopoutWindow.isMinimized())
    douyuTasks?.setRuntime({ ...runtime })
  }
  const lock = () => { runtime.locked = true; refreshRuntime() }
  const unlock = () => { runtime.locked = false; refreshRuntime() }
  const suspend = () => { runtime.suspended = true; backend?.pip.suspend(); refreshRuntime() }
  const resume = () => {
    runtime.suspended = false
    runtime.locked = isLocked()
    backend?.pip.resume()
    refreshRuntime()
    onlineUpdateScheduler.onResume()
  }
  powerMonitor.on('lock-screen', lock)
  powerMonitor.on('unlock-screen', unlock)
  powerMonitor.on('suspend', suspend)
  powerMonitor.on('resume', resume)
  refreshRuntime()
  const scopedService: typeof service = {
    ...service,
    invoke: (method, args, context) => {
      const scope = context?.senderId !== undefined
        ? {
          senderId: context.senderId,
          generation: navigatingWindows.has(context.senderId) ? -1 : (windowDocumentGenerations.get(context.senderId) ?? -1),
        }
        : undefined
      return senderContext.run(scope, () => service.invoke(method, args, context))
    },
  }
  handlers = installIpcHandlers(ipcMain, null, scopedService, {
    ...(DEBUG_BUILD ? {
      openAudioMonitor: async () => {
        if (audioMonitor && !audioMonitor.isDestroyed()) {
          if (!hiddenTestWindows) { if (audioMonitor.isMinimized()) audioMonitor.restore(); audioMonitor.focus() }
          return
        }
        const monitor = new BrowserWindow({ show: false, width: 780, height: 820, minWidth: 470, minHeight: 420,
          title: formatWindowTitle('main', windowTitleTag) + ' - 音频匹配监视器', backgroundColor: '#0d0d0f', icon: join(__dirname, 'icon.png'),
          skipTaskbar: hiddenTestWindows, focusable: !hiddenTestWindows,
          webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, webSecurity: true,
            offscreen: hiddenTestWindows } })
        audioMonitor = monitor
        monitor.removeMenu()
        if (windowTitleTag) monitor.on('page-title-updated', event => event.preventDefault())
        monitor.on('closed', () => { if (audioMonitor === monitor) audioMonitor = null })
        const monitorUrl = APP_URL + 'audio-monitor'
        installExternalNavigation(monitor.webContents, async () => {}, url => url === monitorUrl)
        monitor.webContents.on('will-attach-webview', event => event.preventDefault())
        try {
          await monitor.loadURL(monitorUrl)
          if (!hiddenTestWindows && !monitor.isDestroyed()) monitor.show()
        } catch (error) {
          if (!monitor.isDestroyed()) monitor.destroy()
          throw error
        }
      },
    } : {}),
    windowForContents: sender => BrowserWindow.fromWebContents(sender),
    onWindowReleased: id => {
      backend?.watch.releaseSender(id)
      backend?.releaseSender(id)
      platformRooms?.releaseSender(id)
      void backend?.capture.releaseSender(id).catch(() => {})
    },
    onMainRoomChanged: room => platformRooms?.select(room),
    platformHost,
    resolveBilibiliRoom: async room => {
      if (bilibiliSendFixture?.enabled) return bilibiliSendFixture.resolveRoomNumber(room)
      if (offlineE2e) throw new Error('默认离线测试禁止真实哔哩哔哩房间查询')
      return (await readBilibiliRoomIdentity(room)).room
    },
    allowMethod: (id, method, args) => backend?.pip.permits(id, method, args) === true,
    allowRoom: (id, room) => backend?.pip.permitsRoom(id, room) === true,
    allowEvent: (id, event) => {
      if (id !== backend?.pip.windowId()) return false
      if (event.topic === 'pip' || event.topic === 'danmaku-preferences') return true
      const value = event.data && typeof event.data === 'object' ? event.data as Record<string, unknown> : {}
      if (event.topic === 'buffer') return value.role === backend.pip.state().streamId
      if (event.topic === 'douyu-watch') return backend.pip.state().source?.platform === 'douyu' && value.room === backend.pip.state().source?.sourceRoom
      if (event.topic === 'douyu-delivery' || event.topic === 'douyu-cooldown') {
        const sendContext = backend.pip.state().sendContext
        return !!sendContext.accountId && !!sendContext.room
          && value.accountId === sendContext.accountId
          && value.room === sendContext.room
      }
      return event.topic === 'insights' && !!backend.pip.state().sendContext.room && value.room === backend.pip.state().sendContext.room
    },
  })
  releaseEmbeddedLoginIpc = installEmbeddedLoginIpc(ipcMain, primaryContents, embeddedLogin)
  const releaseBrowserImportIpc = installBrowserImportIpc(ipcMain, primaryContents, browserImports)
  releaseLoginCardIpc = installLoginCardIpc(ipcMain, embeddedLogin)
  const createManagedWindow = (role: Extract<IpcWindowRole, 'start' | 'player'>): ManagedWindowPort => {
    const isStart = role === 'start'
    const titleRole = isStart ? 'start' : windowMode === 'split' ? 'player' : 'main'
    const targetUrl = isStart ? START_URL : windowMode === 'split' ? PLAYER_URL : APP_URL
    const created = new BrowserWindow({
      show: false,
      ...(hiddenTestWindows ? { skipTaskbar: true, focusable: false, fullscreenable: false } : {}),
      width: isStart ? 1100 : 1440,
      height: isStart ? 760 : 900,
      minWidth: isStart ? 760 : 800,
      minHeight: isStart ? 580 : 600,
      title: formatWindowTitle(titleRole, windowTitleTag),
      ...mainWindowChrome(process.platform),
      icon: join(__dirname, 'icon.png'),
      backgroundColor: '#0d0d0f',
      webPreferences: {
        preload: join(__dirname, 'preload.cjs'), contextIsolation: true, sandbox: true,
        nodeIntegration: false, webSecurity: true, backgroundThrottling: false, offscreen: hiddenTestWindows,
      },
    })
    if (windowTitleTag) {
      setWindowTitleTag(created, windowTitleTag)
      created.on('page-title-updated', event => event.preventDefault())
    }
    if (!bootCompleted) startupGuard?.markWindowCreated()
    if (isStart) startWindow = created
    else playerWindow = created
    const winContents = created.webContents
    attachWebContentsDiagnostics(testDiagnostics, winContents, titleRole)
    windowDocumentGenerations.set(winContents.id, 0)
    winContents.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => {
      if (mainFrame && !inPlace) {
        navigatingWindows.add(winContents.id)
        loadedPrimaryWindows.delete(winContents.id)
        bumpWindowGeneration(winContents.id)
      }
    })
    winContents.on('did-navigate', (_event, url) => {
      if (typeof url === 'string' && isAppDocument(url) && !winContents.isDestroyed() && isAppDocument(winContents.mainFrame.url)) {
        navigatingWindows.delete(winContents.id)
      } else {
        navigatingWindows.add(winContents.id)
        loadedPrimaryWindows.delete(winContents.id)
      }
      bumpWindowGeneration(winContents.id)
    })
    winContents.on('did-finish-load', () => {
      if (!winContents.isDestroyed() && isAppDocument(winContents.mainFrame.url) && !navigatingWindows.has(winContents.id)) {
        loadedPrimaryWindows.add(winContents.id)
      }
    })
    if (hiddenTestWindows) { winContents.setFrameRate(60); winContents.startPainting() }
    const releaseState = subscribeWindowState(created)
    const unregisterIpc = handlers!.registerWindow(winContents, { role })
    const contextMenu = installContextMenu(winContents, { window: created })
    let windowClosing = false
    let popout: SecondaryPopoutController | null = null
    let chatPopout: ChatPopoutController | null = null
    if (!isStart) {
      const isAuthorizedPlayerOwner = () => !quitting
        && !windowClosing
        && playerWindow === created
        && !created.isDestroyed()
        && !winContents.isDestroyed()
        && !navigatingWindows.has(winContents.id)
        && workspace.isPlayerSender(winContents.id)
        && workspace.isPlayerPresented()
      const ownerGeneration = () => windowDocumentGenerations.get(winContents.id) ?? -1
      popout = createSecondaryPopoutController(winContents, {
        hiddenTestWindows,
        icon: join(__dirname, 'icon.png'),
        titleTag: windowTitleTag,
        screen,
        ownerWindow: () => created,
        boundsStore: secondaryPopoutBoundsStore,
        isAuthorizedOwner: isAuthorizedPlayerOwner,
        getOwnerGeneration: ownerGeneration,
        onActiveChange: () => syncPlayerBackgroundThrottling(),
        onWindowActivity: refreshRuntime,
        onWindowStateChange: state => {
          if (activeSecondaryPopout === popout) {
            features.publish({ topic: 'secondary-popout-window-state', data: state })
          }
        },
      })
      chatPopout = createChatPopoutController(winContents, {
        hiddenTestWindows,
        icon: join(__dirname, 'icon.png'),
        titleTag: windowTitleTag,
        screen,
        ownerWindow: () => created,
        boundsStore: chatPopoutBoundsStore,
        isAuthorizedOwner: isAuthorizedPlayerOwner,
        getOwnerGeneration: ownerGeneration,
        onActiveChange: () => syncPlayerBackgroundThrottling(),
        onWindowActivity: refreshRuntime,
        onWindowStateChange: state => {
          if (activeChatPopout === chatPopout) {
            features.publish({ topic: 'chat-popout-window-state', data: state })
          }
        },
      })
    }
    if (popout || chatPopout) {
      if (popout) {
        activeSecondaryPopout = popout
        secondaryPopouts.add(popout)
      }
      if (chatPopout) {
        activeChatPopout = chatPopout
        chatPopouts.add(chatPopout)
      }
      winContents.on('did-create-window', (childWindow, details) => {
        if (popout?.isPopoutOpenDetails(details)) popout.attachCreatedWindow(childWindow, details)
        else if (chatPopout?.isPopoutOpenDetails(details)) chatPopout.attachCreatedWindow(childWindow, details)
        else (popout ?? chatPopout)!.rejectUnexpectedWindow(childWindow)
      })
    }
    const allowManagedPopoutOpen = (popout || chatPopout)
      ? (details: Electron.HandlerDetails) => popout?.windowOpenHandler(details) ?? chatPopout?.windowOpenHandler(details) ?? null
      : undefined
    installExternalNavigation(winContents, url => shell.openExternal(url), undefined, undefined, allowManagedPopoutOpen)
    winContents.on('will-attach-webview', event => event.preventDefault())
    const runtimeEvents = ['focus', 'blur', 'minimize', 'restore', 'show', 'hide'] as const
    const emitter: NodeJS.EventEmitter = created
    for (const eventName of runtimeEvents) emitter.on(eventName, refreshRuntime)
    if (!isStart && backend) applyPipPresentation(backend.pip.state())
    winContents.on('did-fail-load', (_event, code, description, _url, isMainFrame) => {
      if (!isMainFrame || code === -3) return
      crashLogger.warn('did-fail-load', undefined, { role, code, description })
      if (bootCompleted) void recoverRenderer(winContents, targetUrl)
    })
    created.on('close', () => {
      windowClosing = true
      popout?.close()
      chatPopout?.close()
    })
    winContents.on('render-process-gone', (_event, details) => {
      popout?.close(true)
      chatPopout?.close(true)
      navigatingWindows.add(winContents.id)
      loadedPrimaryWindows.delete(winContents.id)
      bumpWindowGeneration(winContents.id)
      console.error(`Renderer exited (${role}): ${details.reason}, exitCode ${details.exitCode}`)
      const sandboxCrash = isWindowsSandboxInitCrash({ platform: process.platform, reason: details.reason, exitCode: details.exitCode })
      crashLogger.error('render-process-gone', undefined, { role, reason: details.reason, exitCode: details.exitCode, bootCompleted, sandboxCrash })
      if (details.reason === 'clean-exit' || details.reason === 'killed') {
        if (!quitting && !windowClosing) {
          if (!isStart) void workspace.resetPlayerPlayback()
          if (!created.isDestroyed()) created.close()
        }
        return
      }
      bootCrashObserved = true
      cancelHealthyBootTimer?.()
      if (healthyBootTimer) { clearTimeout(healthyBootTimer); healthyBootTimer = undefined }
      if (!mainBootCompleted && sandboxCrash) sandboxInitCrashDetected = true
      // Record abnormal renderer crashes even during shutdown so an active probe cannot skip fallback.
      startupGuard?.recordRendererCrash()
      if (quitting) return
      const playbackCleanup = !isStart ? workspace.resetPlayerPlayback() : Promise.resolve()
      if (!bootCompleted) {
        if (sandboxCrash) {
          if (!created.isDestroyed()) created.hide()
          reportStartupFailure(new Error(`渲染进程异常退出（${details.reason}，退出码 ${details.exitCode}）`))
        }
        return
      }
      if (!isStart && windowMode === 'split' && startWindow && !startWindow.isDestroyed()) {
        // Keep the Start Menu alive and clean up playback if the secondary player renderer crashes.
        if (!created.isDestroyed()) created.close()
        return
      }
      void playbackCleanup.then(() => {
        if (quitting || created.isDestroyed()) return
        const recovery = recoverRenderer(winContents, targetUrl)
        if (!recovery) {
          if (isStart && windowMode === 'split' && playerWindow && !playerWindow.isDestroyed()) {
            created.close()
            return
          }
          if (!created.isDestroyed()) created.hide()
          reportStartupFailure(new Error(`渲染进程异常退出 (${details.reason}, exitCode ${details.exitCode})`))
          return
        }
        void recovery.catch(() => {
          if (quitting) return
          if (isStart && windowMode === 'split' && playerWindow && !playerWindow.isDestroyed()) {
            if (!created.isDestroyed()) created.close()
            return
          }
          if (!created.isDestroyed()) created.hide()
          reportStartupFailure(new Error(`渲染进程恢复失败 (${details.reason}, exitCode ${details.exitCode})`))
        })
      })
    })
    created.once('closed', () => {
      if (popout) {
        popout.dispose()
        secondaryPopouts.delete(popout)
        if (activeSecondaryPopout === popout) activeSecondaryPopout = null
      }
      if (chatPopout) {
        chatPopout.dispose()
        chatPopouts.delete(chatPopout)
        if (activeChatPopout === chatPopout) activeChatPopout = null
      }
      navigatingWindows.delete(winContents.id)
      loadedPrimaryWindows.delete(winContents.id)
      windowDocumentGenerations.delete(winContents.id)
      retriedBundledWindows.delete(winContents.id)
      windowRecoveries.delete(winContents.id)
      contextMenu.dispose()
      releaseState()
      unregisterIpc()
      for (const eventName of runtimeEvents) emitter.removeListener(eventName, refreshRuntime)
      if (isStart && startWindow === created) startWindow = null
      if (!isStart && playerWindow === created) {
        playerWindow = null
        if (DEBUG_BUILD && audioMonitor && !audioMonitor.isDestroyed()) audioMonitor.destroy()
      }
      if (pendingInstallOwnerWindowId === winContents.id) {
        pendingInstallOwnerWindowId = null
        queueMicrotask(() => {
          if (quitting || !pendingPluginInstall) return
          if (resolvePendingInstallOwnerId() !== null) publishPendingPluginInstall()
        })
      }
      syncPlayerBackgroundThrottling()
      refreshRuntime()
    })
    return {
      id: winContents.id,
      isDestroyed: () => created.isDestroyed(),
      isMinimized: () => !created.isDestroyed() && created.isMinimized(),
      isFocused: () => !created.isDestroyed() && created.isFocused(),
      isVisible: () => !created.isDestroyed() && created.isVisible(),
      restore: () => { if (!created.isDestroyed()) created.restore() },
      show: () => { if (!created.isDestroyed()) created.show() },
      focus: () => { if (!created.isDestroyed()) created.focus() },
      close: () => { if (!created.isDestroyed()) created.close() },
      load: async () => {
        try {
          await created.loadURL(targetUrl)
        } catch (error) {
          if (created.isDestroyed() || fatalSessionCrash) return
          const recovery = recoverRenderer(winContents, targetUrl)
          if (recovery) await recovery
          else throw error
        }
      },
      onClosed: listener => {
        created.on('closed', listener)
        return () => created.removeListener('closed', listener)
      },
      onFocus: listener => {
        created.on('focus', listener)
        return () => created.removeListener('focus', listener)
      },
      onNavigated: listener => {
        const navigated = (_event: unknown, _url: string, inPlace: boolean, mainFrame: boolean) => {
          if (mainFrame && !inPlace) listener()
        }
        winContents.on('did-start-navigation', navigated)
        return () => winContents.removeListener('did-start-navigation', navigated)
      },
    }
  }
  workspace = new WindowWorkspace({
    mode: windowMode,
    present: !hiddenTestWindows,
    createStartWindow: () => createManagedWindow('start'),
    createPlayerWindow: () => createManagedWindow('player'),
    cleanupPlayback: async () => {
      try { activeSecondaryPopout?.close() } catch { /* Ignore close errors. */ }
      try { activeChatPopout?.close() } catch { /* Ignore close errors. */ }
      try { backend?.pip.close() } catch { /* Ignore close errors. */ }
      await Promise.allSettled([
        stopPlayerConnections(backend, peerSync),
        backend?.streams.closeAll(),
        backend?.capture.cancelAll().then(cancelled => {
          if (cancelled && backend) backend.api.publish({ topic: 'capture', data: backend.capture.state() })
        }),
        acquisition.stop('official'),
        acquisition.stop('commentary'),
      ])
      media.clear()
    },
    publish: event => features.publish(event),
    onAllPrimaryClosed: () => {
      void lifecycle.closed().catch(() => { console.error('窗口资源清理失败, 应用将退出.'); app.quit() })
    },
  })
  features.register(createWorkspaceHandlers(workspace))
  const assertAuthorizedPlayerPopoutSender = (senderId: number | undefined): void => {
    const scope = senderContext.getStore()
    if (
      !scope
      || senderId === undefined
      || scope.senderId !== senderId
      || !workspace.isPlayerSender(senderId)
    ) {
      throw new FeatureApiError('forbidden')
    }
    const owner = resolveOwnerWindow(scope)
    if (!owner || owner !== playerWindow) {
      throw new FeatureApiError('forbidden')
    }
  }
  const requireAuthorizedPopoutController = (senderId: number | undefined): SecondaryPopoutController | null => {
    assertAuthorizedPlayerPopoutSender(senderId)
    return activeSecondaryPopout
  }
  const requireAuthorizedChatPopoutController = (senderId: number | undefined): ChatPopoutController | null => {
    assertAuthorizedPlayerPopoutSender(senderId)
    return activeChatPopout
  }
  features.register({
    getSecondaryPopoutWindowState: (args, context) => {
      const controller = requireAuthorizedPopoutController(context.senderId)
      if (args !== undefined) throw new FeatureApiError('invalid-arguments')
      return controller?.getWindowState() ?? null
    },
    controlSecondaryPopoutWindow: (args, context) => {
      const controller = requireAuthorizedPopoutController(context.senderId)
      const action = parsePopoutWindowControlAction(args)
      if (!action) throw new FeatureApiError('invalid-arguments')
      if (!controller) throw new FeatureApiError('not-available')
      const result = controller.invokeWindowControl(action)
      if (!result.ok) {
        throw new FeatureApiError(result.code === 'invalid-arguments' ? 'invalid-arguments' : 'not-available')
      }
      return result.value
    },
    getChatPopoutWindowState: (args, context) => {
      const controller = requireAuthorizedChatPopoutController(context.senderId)
      if (args !== undefined) throw new FeatureApiError('invalid-arguments')
      return controller?.getWindowState() ?? null
    },
    controlChatPopoutWindow: (args, context) => {
      const controller = requireAuthorizedChatPopoutController(context.senderId)
      const action = parseChatPopoutWindowControlAction(args)
      if (!action) throw new FeatureApiError('invalid-arguments')
      if (!controller) throw new FeatureApiError('not-available')
      const result = controller.invokeWindowControl(action)
      if (!result.ok) {
        throw new FeatureApiError(result.code === 'invalid-arguments' ? 'invalid-arguments' : 'not-available')
      }
      return result.value
    },
  })
  activePrimaryWindow = () => {
    const active = workspace.activePrimaryWindow()
    return active ? primaryWindowById(active.id) : null
  }
  openMenuWindow = windowMode === 'split' ? () => workspace.openStartMenu() : undefined
  beginWorkspaceQuit = () => workspace.beginQuit()
  installMainTestHook(globalThis as Record<string, unknown>, { e2e, packaged: app.isPackaged }, () => ({
    ...(onlineUpdateFixture ? { checkStartupUpdate } : {}),
    ...(!app.isPackaged ? { setBrowserImportFixture(scenario: Parameters<BrowserImportFixtures['enable']>[0] = 'accounts') {
      if (!browserImportFixtures) throw new Error('Browser import fixtures are offline-only')
      browserImports.release(); browserImportFixtures.enable(scenario)
    } } : {}),
    setDouyinSendFixture(scenario: DouyinSendFixtureScenario = 'accepted') {
      if (!douyinSendFixture) throw new Error('Douyin send fixture is offline-only')
      douyinMessages.invalidate(); douyinSendFixture.enable(scenario); notifyPluginAuthChanged('douyin')
    },
    getDouyinSendFixture() {
      if (!douyinSendFixture) throw new Error('Douyin send fixture is offline-only')
      return douyinSendFixture.snapshot()
    },
    setBilibiliSendFixture(scenario: BilibiliSendFixtureScenario = 'accepted') {
      if (!bilibiliSendFixture) throw new Error('Bilibili send fixture is offline-only')
      bilibiliMessages.invalidate(); bilibiliSendFixture.enable(scenario); notifyPluginAuthChanged('bilibili')
    },
    getBilibiliSendFixture() {
      if (!bilibiliSendFixture) throw new Error('Bilibili send fixture is offline-only')
      return bilibiliSendFixture.snapshot()
    },
    ...(!app.isPackaged ? {
      setHuyaSendFixture(scenario: HuyaSendFixtureScenario = 'accepted') {
        if (!huyaSendFixture) throw new Error('Huya send fixture is offline-only')
        huyaMessages.invalidate(); huyaSendFixture.enable(scenario); notifyPluginAuthChanged('huya')
      },
      getHuyaSendFixture() {
        if (!huyaSendFixture) throw new Error('Huya send fixture is offline-only')
        return huyaSendFixture.snapshot()
      },
      releaseHuyaPendingVerify() {
        if (!huyaSendFixture) throw new Error('Huya send fixture is offline-only')
        return huyaSendFixture.releasePendingVerify()
      },
    } : {}),
    emitBilibiliFixtureDanmaku(input: { uid: string; username: string; text: string; dmid: string; wholeImage?: boolean }) {
      if (!bilibiliSendFixture) throw new Error('Bilibili send fixture is offline-only')
      return bilibiliSendFixture.emitDanmu(input)
    },
    setSavedRoomFixture(input: string, value: SavedRoomMetadata | null) {
      if (!offlineE2e || app.isPackaged || typeof input !== 'string' || input.length > 500) throw new Error('Metadata fixture is offline-only')
      savedRoomFixtures.set(input, structuredClone(value))
    },
    setFollowingFixtures(sources: FollowingSourceSummary[], lists: Partial<Record<FollowingPlatform, FollowingListResult>>) {
      if (!offlineE2e || app.isPackaged || !Array.isArray(sources)) throw new Error('Following fixture is offline-only')
      followingFixturesInstalled = true
      offlineFollowingSources.splice(0, offlineFollowingSources.length, ...structuredClone(sources))
      offlineFollowingLists.clear()
      for (const [platform, list] of Object.entries(lists)) {
        if (list) offlineFollowingLists.set(platform as FollowingPlatform, structuredClone(list))
      }
      backend?.following.invalidate()
    },
    getWindowState: () => {
      const target = resolveOwnerWindow()
      return target && !target.isDestroyed() ? getWindowState(target) : null
    },
    ...(!app.isPackaged ? { setDouyinEmbeddedLoginFixture(scenario: Parameters<DouyinEmbeddedLoginFixtures['enable']>[0] = 'form') {
      if (!douyinEmbeddedLoginFixtures || !douyinHttpLoginFixtures) throw new Error('Douyin login fixture is offline-only')
      douyinEmbeddedLoginFixtures.enable(scenario)
      douyinHttpLoginFixtures.enable(scenario)
      if (douyinSendFixture && !douyinSendFixture.enabled) { douyinSendFixture.enable('saved-login'); notifyPluginAuthChanged('douyin') }
    }, async completeDouyinEmbeddedLoginFixture(authenticated = true) {
      if (!douyinHttpLoginFixtures || embeddedLogin.state()?.platform !== 'douyin') throw new Error('No active Douyin login fixture')
      await douyinHttpLoginFixtures.complete(authenticated)
    }, getDouyinEmbeddedLoginFixtureState() {
      if (!douyinHttpLoginFixtures) throw new Error('Douyin login fixture is offline-only')
      return douyinHttpLoginFixtures.state(embeddedLogin.state() !== null)
    } } : {}),
    ...(!app.isPackaged ? { setEmbeddedLoginFixture() {
      if (!embeddedLoginFixtures) throw new Error('Embedded login fixture is offline-only')
      embeddedLoginFixtures.enable()
    }, setEmbeddedLoginFixtureScenario(scenario: 'second-factor' | 'second-factor-stalled' | 'second-factor-render' | 'second-factor-v4' | 'challenge' | 'unknown' | 'sms-captcha' | 'password-error' | 'captcha-phases' | 'huya-captcha-child' | 'huya-captcha-parent') {
      if (!embeddedLoginFixtures) throw new Error('Embedded login fixture is offline-only')
      embeddedLoginFixtures.setScenario(scenario)
    }, async setEmbeddedLoginFixtureCooldown(seconds: number) {
      if (!embeddedLoginFixtures || !Number.isInteger(seconds) || seconds < 0 || seconds > 300) throw new Error('Invalid offline cooldown')
      embeddedLoginFixtures.setCooldown(seconds)
      const views = (await import('electron')).webContents.getAllWebContents()
      for (const view of views) if (!view.isDestroyed() && ['https://passport.douyu.com/member/login', 'https://www.huya.com/'].includes(view.getURL())) {
        for (const frame of view.mainFrame.framesInSubtree) await frame.executeJavaScript(`globalThis.__fixtureSetCooldown?.(${seconds})`).catch(() => {})
      }
    }, async completeEmbeddedLoginFixture(platform: EmbeddedLoginPlatform, authenticated = true) {
      if (!embeddedLoginFixtures || embeddedLogin.state()?.platform !== platform) throw new Error('No active offline login fixture')
      await embeddedLoginFixtures.complete(platform, authenticated)
    }, getEmbeddedLoginFixtureState() {
      if (!embeddedLoginFixtures) throw new Error('Embedded login fixture is offline-only')
      return embeddedLoginFixtures.state(embeddedLogin.state() !== null)
    }, setDouyuToolsFixture() {
      if (!offlineE2e) throw new Error('Douyu tools fixture is offline-only')
      douyuToolsFixture = true
    }, setDouyuCredentialsFixture(missingUsername: boolean) {
      if (!offlineE2e) throw new Error('Credential fixture is offline-only')
      const fields = { acf_uid: '42', dy_did: '1'.repeat(32), acf_username: 'fixture-user', acf_auth_wl: 'fixture-auth' }
      new CookieStore(userDataDir).write('douyu', Object.entries(fields).filter(([name]) => !missingUsername || name !== 'acf_username').flatMap(([name, value]) => [
        { domain: '.douyu.com', path: '/', secure: true, session: true, name, value: name === 'acf_uid' ? '99' : value },
        { domain: 'www.douyu.com', hostOnly: true, path: '/', secure: true, session: true, name, value },
      ]))
    }, setDouyuActivityFixtureOutcome(outcome: 'scheduled' | 'waiting-user' | 'succeeded') {
      if (!offlineE2e || !douyuToolsFixture || !['scheduled', 'waiting-user', 'succeeded'].includes(outcome)) throw new Error('Invalid activity fixture')
      activityFixtureOutcome = outcome
    }, getDouyuActivitiesFixture() {
      if (!offlineE2e || !douyuToolsFixture) throw new Error('Activity fixture unavailable')
      return { attempts: activityRunsFixture.map(item => ({ ...item })), rooms: [...officialRoomFixture] }
    }, setDouyuRenewalFixture(stock: number, outcome: 'receipt-received' | 'unknown' = 'receipt-received') {
      if (!offlineE2e || !douyuToolsFixture || !Number.isSafeInteger(stock) || stock < 0 || stock > 1000 || !['receipt-received', 'unknown'].includes(outcome)) throw new Error('Invalid renewal fixture')
      renewalFixture = { stock, outcome }
      renewalDonationsFixture.length = 0
    }, getDouyuRenewalDonationsFixture() {
      if (!offlineE2e || !douyuToolsFixture || !renewalFixture) throw new Error('Renewal fixture unavailable')
      return renewalDonationsFixture.map(input => ({ ...input }))
    }, createDouyuSocketFixture(url: string) {
      if (!offlineE2e || !/^ws:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/$/.test(url)) throw new Error('Invalid local socket fixture')
      return new NativeMessageSocket(url, networkRuntimePath, [new URL(url).hostname.replace(/^\[|\]$/g, '')])
    }, getDouyuSentFixture() {
      if (!offlineE2e || !douyuToolsFixture) throw new Error('Douyu send fixture is offline-only')
      return douyuSentFixture.map(input => ({ ...input }))
    }, setDouyuSendFixtureOutcome(outcome: 'succeeded' | 'waiting-user') {
      if (!offlineE2e || !douyuToolsFixture || !['succeeded', 'waiting-user'].includes(outcome)) throw new Error('Invalid send fixture')
      douyuSendFixtureOutcome = outcome
    }, setDouyuRoomFixture(mapping: Record<string, string | null>) {
      if (!offlineE2e || Object.keys(mapping).length > 128 || Object.entries(mapping).some(([key, value]) => !/^[1-9][0-9]{0,11}$/.test(key) || (value !== null && !/^[1-9][0-9]{0,11}$/.test(value)))) throw new Error('Invalid room fixture')
      const cloned = { ...mapping }
      roomFixture = room => {
        if (!Object.hasOwn(cloned, room)) throw new Error('Missing identity fixture')
        return '<script id="vike_pageContext" type="application/json">' + JSON.stringify({ pageProps: { room: { roomInfo: { roomInfo: cloned[room] ? { rid: Number(cloned[room]) } : {} } } } }) + '</script>'
      }
      offlineFixtureRouter?.registerLayer('douyu', {
        net: async (input, signal) => {
          if (signal.aborted) throw new DOMException('Aborted', 'AbortError')
          const parsed = new URL(input.url)
          const match = parsed.origin === 'https://m.douyu.com' ? /^\/([1-9][0-9]{0,11})$/.exec(parsed.pathname) : null
          if (!match) return null
          const room = match[1]!
          if (!Object.hasOwn(cloned, room)) return null
          return {
            status: 200,
            ok: true,
            url: input.url,
            headers: { 'content-type': 'text/html; charset=utf-8' },
            bodyText: roomFixture!(room),
            dispatched: true,
          }
        },
        socket: input => {
          const parsed = new URL(input.url)
          if (parsed.hostname !== 'danmuproxy.douyu.com' && parsed.hostname !== 'wsproxy.douyu.com') return null
          return { binaryType: 'arraybuffer', send() {}, close() {}, addEventListener() {} }
        },
      }, OFFLINE_LAYER_PRIORITY.douyu)
    }, setToolUpdateFixture(bytes: Uint8Array, outcome: 'success' | 'hash-mismatch' | 'network-error') {
      const content = Buffer.from(bytes)
      if (!content.length || content.length > 64 * 1048576 || !['success', 'hash-mismatch', 'network-error'].includes(outcome)) throw new Error('Invalid update fixture')
      const asset = ytdlpReleaseAsset()
      if (!asset) throw new Error('Unsupported offline tool update platform')
      const version = toolsLock.ytdlpVersion
      const base = `https://github.com/yt-dlp/yt-dlp/releases/download/${version}/`
      const sums = `${outcome === 'hash-mismatch' ? '0'.repeat(64) : createHash('sha256').update(content).digest('hex')}  ${asset}\n`
      fixtureRequest = async url => {
        if (outcome === 'network-error') throw new Error('Offline fixture network failure')
        if (url === 'https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest') return new Response(JSON.stringify({ tag_name: version, draft: false, prerelease: false, assets: [
          { name: asset, browser_download_url: base + asset, size: content.length },
          { name: 'SHA2-256SUMS', browser_download_url: base + 'SHA2-256SUMS', size: Buffer.byteLength(sums) },
        ] }))
        if (url === base + 'SHA2-256SUMS') return new Response(sums)
        if (url === base + asset) return new Response(content)
        throw new Error('Unknown offline fixture request')
      }
    } } : {}),
    emitDanmaku: (room: string, event: string, data: unknown) => {
      if (offlineE2e && event === 'danmaku') backend?.observeFixture(data as Parameters<DanmakuFeatures['observe']>[0])
      if (offlineLottery && event === 'state' && /^[1-9]\d{0,11}$/.test(room)) {
        backend?.observeFixtureLotteryConnection(room, (data as { state?: unknown } | null)?.state === 'connected')
      }
      return handlers!.emitDanmaku(room, event, data)
    },
    ...(offlineLottery ? {
      setDouyuLotteryFixture(value: NonNullable<typeof douyuLotteryFixture>) {
        douyuLotteryFixture = structuredClone(value)
        douyuLotteryOpened.length = 0
      },
      getDouyuLotteryFixtureEvidence: () => ({ opened: [...douyuLotteryOpened] }),
    } : {}),
    setDouyuRoomStatusFixture: (room: string, live: boolean, replay: boolean) => {
      if (!offlineE2e || !/^[1-9][0-9]{0,11}$/.test(room) || typeof live !== 'boolean' || typeof replay !== 'boolean') throw new Error('Invalid offline room status fixture')
      backend?.insights.signal({ kind: 'live', room, live, replay, receivedAt: Date.now() })
    },
    youtubeDiagnostics: () => youtubeDiagnostics,
    bufferDiagnostics: () => bufferDiagnostics,
    adaptiveStats: () => adaptiveStats,
    // A fixed fixture capability exists only in the main-process E2E harness.
    bufferFixture: (options?: {
      role?: 'official' | 'commentary'
      source?: 'official' | 'commentary' | 'commentary-hls'
      lowLatency?: boolean
      useUserDataFlv?: boolean
    }) => buffer.start(options?.role ?? 'official', async () => ({
      url: pathToFileURL(options?.useUserDataFlv
        ? join(app.getPath('userData'), 'llhls-e2e-fixture.flv')
        : options?.source === 'official'
          ? join(clientDir, 'test-sources/official.mp4')
          : options?.source === 'commentary'
            ? join(clientDir, 'test-sources/commentary.mp4')
            : join(clientDir, 'test-sources/commentary-hls/index.m3u8')).href,
      realtime: true,
      ...(options?.useUserDataFlv ? { inputContainer: 'flv' as const } : {}),
      ...(options?.lowLatency !== undefined ? { lowLatency: options.lowLatency } : {}),
    })),
    bufferWaiterCount: () => buffer.activeWaiterCount(),
    ...(!app.isPackaged ? {
      setPlatformTransportFixture(fixture: {
        net?: PluginOfflineNetHandler
        stream?: PluginOfflineStreamHandler
        socket?: PluginOfflineSocketHandler
        ytdlp?: PluginOfflineYtDlpHandler
        auth?: PluginAuthOfflineHandler
        media?: (url: string, init?: RequestInit) => Promise<Response | null>
      } | null) {
        if (offlineFixtureRouter) {
          if (fixture) {
            offlineFixtureRouter.registerLayer('transport', fixture, OFFLINE_LAYER_PRIORITY.transport)
          } else {
            offlineFixtureRouter.unregisterLayer('transport')
          }
        } else {
          pluginNetworkBridge.setOfflineHandlers({ net: fixture?.net, stream: fixture?.stream })
          pluginSocketBridge.setOfflineHandler(fixture?.socket)
          pluginToolsBridge?.setOfflineHandler(fixture?.ytdlp)
          pluginAuthBridge.setOfflineHandler(fixture?.auth)
        }
      },
      getActivePluginWorkerIds: () => pluginManager?.getActiveWorkerIds() ?? [],
      getPlatformInvocationStats: () => platformHost.getInvocationStats(),
      resetPlatformInvocationStats: () => platformHost.resetInvocationStats(),
      getPlatformCatalog: () => platformHost.getPlatformCatalog(),
    } : {}),
  }))
  const index = join(clientDir, 'index.html')
  if (process.env.STREAM_SYNC_DEV === '1') {
    watchFile(index, { interval: 500 }, () => {
      for (const target of primaryContents()) target.reload()
    })
  }
  let cleanup: Promise<void> | undefined
  dispose = () => cleanup ??= (async () => {
    if (healthyBootTimer) { clearTimeout(healthyBootTimer); healthyBootTimer = undefined }
    if (onlineUpdateBootTimer) { clearTimeout(onlineUpdateBootTimer); onlineUpdateBootTimer = undefined }
    cancelHealthyBootTimer = undefined
    onlineUpdateScheduler.dispose()
    activePrimaryWindow = () => null
    openMenuWindow = undefined
    beginWorkspaceQuit = undefined
    for (const controller of [...secondaryPopouts]) {
      try { controller.dispose() } catch { /* Ignore popout shutdown errors. */ }
    }
    secondaryPopouts.clear()
    activeSecondaryPopout = null
    for (const controller of [...chatPopouts]) {
      try { controller.dispose() } catch { /* Ignore popout shutdown errors. */ }
    }
    chatPopouts.clear()
    activeChatPopout = null
    await workspace.dispose()
    releaseOnlineUpdate()
    peerSync.dispose()
    onlineUpdates.dispose()
    powerMonitor.removeListener('lock-screen', lock)
    powerMonitor.removeListener('unlock-screen', unlock)
    powerMonitor.removeListener('suspend', suspend)
    powerMonitor.removeListener('resume', resume)
    releaseAccountEvents?.()
    releasePlatformSources()
    platformRooms?.dispose()
    releasePipPresentation?.()
    desktopNotifications.dispose()
    handleExternalPluginFile = null
    pendingPluginInstall = null
    pendingInstallOwnerWindowId = null
    confirmingPluginInstallId = null
    await pluginManager?.dispose()
    giftIcons.dispose()
    await backend?.dispose()
    if (!backend) features.dispose()
    danmakuFeatures?.dispose()
    douyuTasks?.dispose()
    douyuMessageSender?.dispose()
    douyinMessages.dispose()
    huyaMessages.dispose()
    bilibiliMessages.dispose()
    douyuGatewayCoordinator.dispose()
    unwatchFile(index)
    releaseEmbeddedLoginIpc?.()
    releaseBrowserImportIpc()
    browserImports.dispose()
    releaseLoginCardIpc?.()
    await embeddedLogin.dispose()
    handlers?.dispose()
    service.dispose()
    acquisition.dispose()
    await Promise.all([media.dispose(), gateway.dispose(), ytdlp.dispose(), buffer.dispose(), logins.dispose(), douyuAccounts?.dispose()])
    offlineFixtureRouter?.clear()
    media.clear()
    protocol.unhandle('app')
    delete (globalThis as { __streamSyncerTest?: unknown }).__streamSyncerTest
    globalThis.fetch = nativeFetch
    if (offlineE2e) session.defaultSession.webRequest.onBeforeRequest(null)
    dispose = undefined
  })()
  await workspace.openInitial()
  if (fatalSessionCrash) return
  bootCompleted = true
  mainBootCompleted = true
  if (!bootCrashObserved) {
    cancelHealthyBootTimer = () => {
      if (healthyBootTimer) {
        clearTimeout(healthyBootTimer)
        healthyBootTimer = undefined
      }
    }
    healthyBootTimer = setTimeout(() => {
      healthyBootTimer = undefined
      cancelHealthyBootTimer = undefined
      if (bootCrashObserved) return
      sandboxInitCrashDetected = false
      startupGuard?.markHealthy()
      if (coreBoot?.phase === 'verifying') {
        const commitResult = coreBoot.commitHealthy()
        if (commitResult.committed) {
          void pluginManager?.commitPendingBundledTx().catch((error) => {
            crashLogger.warn('plugin-bundled-tx-commit-failed', error, {
              version: coreBoot.version,
              activeSlot: coreBoot.activeSlot,
            })
          })
          crashLogger.info('core-update-committed', {
            version: coreBoot.version,
            activeSlot: coreBoot.activeSlot,
            registrySynced: commitResult.registrySynced,
            ...(commitResult.registryError ? { registryError: commitResult.registryError } : {}),
          })
          onlineUpdates.pruneStagedCoreCache()
          if (trustedOnlineUpdateSource && ((!e2e && !offlineE2e) || onlineUpdateAutoCheck) && !quitting && !fatalSessionCrash) {
            onlineUpdateScheduler.start()
          }
        }
      } else if (coreBoot?.phase === 'committed') {
        const reconciled = reconcileNsisUninstallRegistrySync(coreBoot.installDir)
        if (reconciled.synced) {
          crashLogger.info('core-update-registry-reconciled', { version: reconciled.version ?? coreBoot.version })
        } else if (reconciled.error) {
          crashLogger.warn('core-update-registry-reconcile-failed', undefined, { version: reconciled.version ?? coreBoot.version, error: reconciled.error })
        }
      }
      crashLogger.info('boot-healthy')
    }, 3_000)
    healthyBootTimer.unref?.()
  }
  if (trustedOnlineUpdateSource && ((!e2e && !offlineE2e) || onlineUpdateAutoCheck)
    && !(coreBoot?.phase === 'verifying' && coreBoot.isVerificationOwner)) {
    onlineUpdateBootTimer = setTimeout(() => {
      onlineUpdateBootTimer = undefined
      if (quitting || fatalSessionCrash) return
      if (coreBoot?.phase === 'verifying' && coreBoot.isVerificationOwner) return
      onlineUpdateScheduler.start()
    }, 3_000)
    onlineUpdateBootTimer.unref?.()
  }
}
if (shouldBoot) {
  void app.whenReady().then(() => {
    nativeTheme.themeSource = 'dark'
    if (hiddenTestWindows && process.platform === 'darwin') app.setActivationPolicy('prohibited')
    const template = applicationMenu(process.platform, showMenuOrMainWindow)
    Menu.setApplicationMenu(template ? Menu.buildFromTemplate(template) : null)
    showMainWindow()
    void ensureWindowsFyFileAssociation({
      isPackaged: app.isPackaged,
      isTestMode: process.env.STREAM_SYNC_E2E === '1' || process.env.STREAM_SYNC_OFFLINE_E2E === '1' || Boolean(windowTitleTag),
      isIsolatedUserData: Boolean(
        process.env.STREAM_SYNC_USER_DATA_DIR
        || disposableOfflineUserDataDir
        || app.commandLine.hasSwitch('user-data-dir'),
      ),
      execPath: process.execPath,
    }).then((assoc) => {
      if (assoc.status === 'registered' || assoc.status === 'failed' || assoc.status === 'skipped-other-handler') {
        crashLogger.info('plugin-file-association', assoc)
      }
    }).catch(() => { /* Best-effort registration never blocks startup. */ })
  }).catch(reportStartupFailure)
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit() })
  app.on('will-quit', () => {
    if (disposableOfflineUserDataDir) {
      try { rmSync(disposableOfflineUserDataDir, { recursive: true, force: true }) } catch { /* Best-effort temp cleanup. */ }
      disposableOfflineUserDataDir = null
    }
    if (!pendingWillQuitRelaunch) return
    pendingWillQuitRelaunch = false
    const relaunchArgs = pendingWillQuitRelaunchArgs ?? stripPluginPackageArgs(process.argv.slice(1))
    pendingWillQuitRelaunchArgs = undefined
    app.releaseSingleInstanceLock()
    app.relaunch({ args: relaunchArgs })
  })
  app.on('before-quit', (event) => {
    if (shutdownComplete) return
    if (quitting) { event.preventDefault(); return }
    event.preventDefault()
    quitting = true
    legacyFrontendCleanupAbort.abort()
    beginWorkspaceQuit?.()
    // NSIS may close a running application after a short grace period. Finish all data and
    // media cleanup first; never let an installer race the asynchronous normal shutdown.
    const intent = exitCoordinator.beginQuit()
    void (async () => {
      await lifecycle.quit()
      if (!fatalSessionCrash) startupGuard?.markCleanExit()
      if (!fatalSessionCrash && !bootCrashObserved && coreBoot?.phase === 'verifying') {
        if (intent?.kind === 'relaunch' && (intent.reason === 'hardware-acceleration-recovery' || intent.reason === 'decoder-preferences' || intent.reason === 'plugin-safe-mode' || intent.reason === 'plugin-safe-mode-exit')) {
          coreBoot.markSafeRestartHandoff(app.getPath('userData'))
        } else if (intent?.kind !== 'relaunch') {
          coreBoot.markCleanClose()
        }
      }
      if (intent?.kind === 'installer') {
        try {
          await launchApplicationInstaller(intent.userDataDir, intent.file, undefined, {
            verifyBeforeSpawn: intent.verifyBeforeLaunch,
            runWithInstallLock: intent.runWithInstallLock,
          })
        } catch (error) {
          if (error instanceof InstallerAuthorizationRevokedError) {
            crashLogger.warn('installer-launch-aborted-authorization-revoked', undefined, { file: intent.file })
            if (process.env.STREAM_SYNC_E2E !== '1') {
              dialog.showErrorBox('完整应用更新已取消', '检测到更新状态已变更或撤回，已取消启动安装向导。应用将重新启动。')
            }
            pendingWillQuitRelaunch = true
          } else {
            throw error
          }
        }
      } else if (intent?.kind === 'relaunch' || relaunchAfterQuit) {
        relaunchAfterQuit = false
        pendingWillQuitRelaunch = true
        const pendingPackages = relaunchWithPluginFilePaths.splice(0)
        const baseArgs = stripPluginPackageArgs(process.argv.slice(1))
        if (intent?.kind === 'relaunch' && intent.reason === 'plugin-safe-mode') {
          const args = baseArgs.filter(arg => arg !== '--safe-mode')
          args.push('--safe-mode', ...pendingPackages)
          pendingWillQuitRelaunchArgs = args
        } else if (intent?.kind === 'relaunch' && intent.reason === 'plugin-safe-mode-exit') {
          const args = baseArgs.filter(arg => arg !== '--safe-mode')
          args.push(...pendingPackages)
          pendingWillQuitRelaunchArgs = args
        } else if (pendingPackages.length > 0) {
          pendingWillQuitRelaunchArgs = [...baseArgs, ...pendingPackages]
        }
      }
    })().catch((error) => {
      crashLogger.error('before-quit-error', error)
      if (intent?.kind === 'installer') {
        dialog.showErrorBox('完整应用更新未启动', '安装向导启动失败，未安装更新。应用将重新启动，请稍后重试。')
        pendingWillQuitRelaunch = true
      } else if (intent?.kind === 'relaunch' || relaunchAfterQuit) {
        pendingWillQuitRelaunch = true
      }
    }).finally(() => { shutdownComplete = true; app.quit() })
  })
}
