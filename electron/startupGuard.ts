import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { DecoderPreferenceState } from './decoderPreferences'
import { stripPluginPackageArgs } from './plugins/fileAssociation'

export type StartupStage = 'booting' | 'window-created' | 'healthy' | 'clean-exit'

export type SafeModeReason =
  | 'gpu-crash'
  | 'renderer-crash'
  | 'unclean-boot'
  | 'manual-safe-restart'
  | 'persisted'

export type HardwareAccelerationDisableReason = SafeModeReason | 'command-line'

export type HardwareAccelerationProbeTrigger = 'user-recovery' | 'app-upgrade'

export type HardwareAccelerationProbeState = 'pending' | 'active'

export interface StartupState {
  version: 1
  uncleanBoots: number
  gpuCrashCount: number
  rendererCrashCount: number
  disableHardwareAcceleration: boolean
  /** Reason persisted safe mode was engaged, when known. */
  safeModeReason?: SafeModeReason
  /** App version in which safe mode was engaged, used for single-shot upgrade probes. */
  disabledAppVersion?: string
  /** Last app version that actually attempted a hardware-accelerated boot. */
  lastAppVersion?: string
  /** Single-shot probe lifecycle: 'pending' awaits next eligible launch, 'active' is running now. */
  hardwareAccelerationProbe?: HardwareAccelerationProbeState
  lastStage: StartupStage
  updatedAt: number
}

export interface BootDecision {
  disableHardwareAcceleration: boolean
  selfHealed: boolean
  cachesPurged: string[]
  hardwareAccelerationProbe: boolean
  probeTrigger: HardwareAccelerationProbeTrigger | null
  disableReason: HardwareAccelerationDisableReason | null
  state: StartupState
}

export interface HardwareAccelerationState {
  /** Effective hardware acceleration status for the current running process. */
  enabled: boolean
  /** True when StartupGuard safe mode disabled hardware acceleration for this boot. */
  safeModeActive: boolean
  /** True when startup-state.json currently disables hardware acceleration for the next boot. */
  persistedSafeMode: boolean
  /** Why hardware acceleration is disabled (or scheduled to be disabled on next launch). */
  reason: HardwareAccelerationDisableReason | null
  /** True when disabled via --disable-gpu or STREAM_SYNC_DISABLE_GPU=1 on this launch. */
  forcedByCommandLine: boolean
  /** True when recovery has been saved and will take effect after restarting the app. */
  recoveryPending: boolean
  /** True while this launch is running a single-shot recovery or upgrade probe. */
  probing: boolean
  /** What initiated the current probe, when applicable. */
  probeTrigger: HardwareAccelerationProbeTrigger | null
  /** True when the user can clear persisted safe mode from Settings. */
  canRecover: boolean
  /** True when restarting the app can apply hardware acceleration recovery. */
  canRestartToRecover: boolean
}

export interface HardwareAccelerationRecoveryResult {
  state: HardwareAccelerationState
  restarting: boolean
}

export interface HardwareAccelerationService {
  get(): HardwareAccelerationState
  recover(
    options: { restart: boolean },
    context?: { readonly senderId?: number },
  ): Promise<HardwareAccelerationRecoveryResult> | HardwareAccelerationRecoveryResult
}

export type HardwareAccelerationErrorCode =
  | 'forbidden'
  | 'busy'
  | 'not-needed'
  | 'forced-by-command-line'
  | 'settings-write-failed'

export class HardwareAccelerationError extends Error {
  constructor(public readonly code: HardwareAccelerationErrorCode, message: string) {
    super(message)
    this.name = 'HardwareAccelerationError'
  }
}

export interface StartupGuardOptions {
  forceHardwareAcceleration?: boolean
  forceDisableGpu?: boolean
  appVersion?: string
  now?: () => number
}

export const STARTUP_STATE_FILE = 'startup-state.json'
export const WINDOWS_SANDBOX_BREAKPOINT_EXIT_CODE = -2147483645 // 0x80000003 (STATUS_BREAKPOINT)
export const WINDOWS_SANDBOX_BREAKPOINT_EXIT_CODE_UNSIGNED = 0x80000003
const MAX_STATE_BYTES = 4096
const CRASH_THRESHOLD = 2

export interface RendererGoneSignal {
  platform: NodeJS.Platform
  reason: string
  exitCode: number
}

/** Detect Windows renderer sandbox initialization breakpoint crashes (0x80000003 / -2147483645). */
export function isWindowsSandboxInitCrash(signal: RendererGoneSignal): boolean {
  return signal.platform === 'win32'
    && signal.reason === 'crashed'
    && (signal.exitCode === WINDOWS_SANDBOX_BREAKPOINT_EXIT_CODE
      || signal.exitCode === WINDOWS_SANDBOX_BREAKPOINT_EXIT_CODE_UNSIGNED)
}

/** Never carry a sandbox override or one-shot `.fy` file path into startup recovery. */
export function buildSafeRestartArgs(argv: readonly string[]): string[] {
  return stripPluginPackageArgs(argv.slice(1)).filter(arg => !/^--no-sandbox(?:=|$)/.test(arg))
}

/** GPU/shader cache directories safe to purge before a hardware acceleration recovery probe. */
export const GPU_SHADER_CACHES = [
  'GPUCache',
  'DawnGraphiteCache',
  'DawnWebGPUCache',
  'GrShaderCache',
  'ShaderCache',
] as const

/** Pure transient Chromium cache directories safe to purge without affecting user credentials or settings. */
export const TRANSIENT_CHROMIUM_CACHES = [
  ...GPU_SHADER_CACHES,
  'Code Cache',
  'Cache',
] as const

const STAGES: ReadonlySet<string> = new Set(['booting', 'window-created', 'healthy', 'clean-exit'])
const SAFE_MODE_REASONS: ReadonlySet<string> = new Set([
  'gpu-crash',
  'renderer-crash',
  'unclean-boot',
  'manual-safe-restart',
  'persisted',
])
const CRASH_SAFE_MODE_REASONS: ReadonlySet<SafeModeReason> = new Set([
  'gpu-crash',
  'renderer-crash',
  'unclean-boot',
])

function normalizeAppVersion(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return /^[A-Za-z0-9._+-]{1,64}$/.test(trimmed) ? trimmed : undefined
}

function normalizeSafeModeReason(value: unknown): SafeModeReason | undefined {
  return typeof value === 'string' && SAFE_MODE_REASONS.has(value) ? value as SafeModeReason : undefined
}

function normalizeProbeState(value: unknown): HardwareAccelerationProbeState | undefined {
  if (value === 'pending' || value === 'active') return value
  return undefined
}

const SEMVER_CORE = '(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)'
const SEMVER_PRERELEASE_ID = '(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)'
const SEMVER_BUILD_ID = '[0-9A-Za-z-]+'
const SEMVER_RE = new RegExp(`^${SEMVER_CORE}(?:-(${SEMVER_PRERELEASE_ID}(?:\\.${SEMVER_PRERELEASE_ID})*))?(?:\\+${SEMVER_BUILD_ID}(?:\\.${SEMVER_BUILD_ID})*)?$`)

function parseSemver(version: string): { major: bigint; minor: bigint; patch: bigint; prerelease: string[] } | null {
  const match = SEMVER_RE.exec(version)
  if (!match) return null
  return {
    major: BigInt(match[1]!),
    minor: BigInt(match[2]!),
    patch: BigInt(match[3]!),
    prerelease: match[4] ? match[4].split('.') : [],
  }
}

/** True only when `next` is strictly higher than `previous` according to SemVer 2.0.0. */
export function isVersionUpgrade(previous: string | undefined, next: string | undefined): boolean {
  if (!previous || !next) return false
  const a = parseSemver(previous)
  const b = parseSemver(next)
  if (!a || !b) return false
  if (a.major !== b.major) return b.major > a.major
  if (a.minor !== b.minor) return b.minor > a.minor
  if (a.patch !== b.patch) return b.patch > a.patch
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return false
  if (a.prerelease.length === 0) return false
  if (b.prerelease.length === 0) return true
  const length = Math.max(a.prerelease.length, b.prerelease.length)
  for (let i = 0; i < length; i++) {
    const left = a.prerelease[i]
    const right = b.prerelease[i]
    if (left === undefined) return true
    if (right === undefined) return false
    if (left === right) continue
    const leftNum = /^\d+$/.test(left)
    const rightNum = /^\d+$/.test(right)
    if (leftNum && rightNum) return BigInt(right) > BigInt(left)
    if (leftNum !== rightNum) return !rightNum
    return right > left
  }
  return false
}

/**
 * Reconcile saved decoder preferences with StartupGuard safe mode so the IPC
 * reflects actual software decoding without falsely marking CLI overrides.
 */
export function effectiveDecoderPreferenceState(
  base: DecoderPreferenceState,
  hardwareAccelerationDisabled: boolean,
): DecoderPreferenceState {
  if (!hardwareAccelerationDisabled) return base
  return {
    ...base,
    effectiveMode: 'software',
    restartRequired: base.forcedByCommandLine ? base.mode !== 'software' : false,
  }
}

function defaultState(now: number): StartupState {
  return {
    version: 1,
    uncleanBoots: 0,
    gpuCrashCount: 0,
    rendererCrashCount: 0,
    disableHardwareAcceleration: false,
    lastStage: 'clean-exit',
    updatedAt: now,
  }
}

function clampCounter(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? Math.min(10, value) : 0
}

function readState(file: string, now: number): StartupState {
  let fd: number | undefined
  try {
    const lstat = fs.lstatSync(file)
    if (!lstat.isFile() || lstat.isSymbolicLink() || lstat.size > MAX_STATE_BYTES) return defaultState(now)
    fd = fs.openSync(file, 'r')
    const stat = fs.fstatSync(fd)
    if (!stat.isFile() || stat.size > MAX_STATE_BYTES) return defaultState(now)
    const buffer = Buffer.alloc(MAX_STATE_BYTES + 1)
    let length = 0
    for (;;) {
      const count = fs.readSync(fd, buffer, length, buffer.length - length, null)
      length += count
      if (!count || length > MAX_STATE_BYTES) break
    }
    if (length > MAX_STATE_BYTES) return defaultState(now)
    const raw: unknown = JSON.parse(buffer.subarray(0, length).toString('utf8'))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return defaultState(now)
    const record = raw as Record<string, unknown>
    if (record.version !== 1) return defaultState(now)
    const disableHardwareAcceleration = record.disableHardwareAcceleration === true
    const safeModeReason = disableHardwareAcceleration ? normalizeSafeModeReason(record.safeModeReason) : undefined
    const disabledAppVersion = disableHardwareAcceleration ? normalizeAppVersion(record.disabledAppVersion) : undefined
    const lastAppVersion = normalizeAppVersion(record.lastAppVersion)
    const hardwareAccelerationProbe = disableHardwareAcceleration ? undefined : normalizeProbeState(record.hardwareAccelerationProbe)
    return {
      version: 1,
      uncleanBoots: clampCounter(record.uncleanBoots),
      gpuCrashCount: clampCounter(record.gpuCrashCount),
      rendererCrashCount: clampCounter(record.rendererCrashCount),
      disableHardwareAcceleration,
      ...(safeModeReason ? { safeModeReason } : {}),
      ...(disabledAppVersion ? { disabledAppVersion } : {}),
      ...(lastAppVersion ? { lastAppVersion } : {}),
      ...(hardwareAccelerationProbe ? { hardwareAccelerationProbe } : {}),
      lastStage: typeof record.lastStage === 'string' && STAGES.has(record.lastStage)
        ? record.lastStage as StartupStage
        : 'clean-exit',
      updatedAt: typeof record.updatedAt === 'number' && Number.isSafeInteger(record.updatedAt) && record.updatedAt >= 0
        ? record.updatedAt
        : now,
    }
  } catch {
    return defaultState(now)
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd) } catch { /* Ignore close errors. */ }
    }
  }
}

function writeState(root: string, file: string, state: StartupState): boolean {
  let temporary: string | undefined
  let fd: number | undefined
  try {
    if (!fs.existsSync(root)) fs.mkdirSync(root, { recursive: true, mode: 0o700 })
    const rootStat = fs.lstatSync(root)
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return false
    if (fs.existsSync(file)) {
      const fileStat = fs.lstatSync(file)
      if (!fileStat.isFile() || fileStat.isSymbolicLink()) return false
    }
    temporary = path.join(root, `.startup-state-${randomUUID()}.tmp`)
    fd = fs.openSync(temporary, 'wx', 0o600)
    fs.writeFileSync(fd, JSON.stringify(state) + '\n', 'utf8')
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = undefined
    fs.renameSync(temporary, file)
    temporary = undefined
    return true
  } catch {
    // Sentinel persistence is best-effort during boot; explicit recovery checks the return value.
    return false
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd) } catch { /* Ignore close errors. */ }
    }
    if (temporary !== undefined) {
      try { fs.rmSync(temporary, { force: true }) } catch { /* Ignore cleanup errors. */ }
    }
  }
}

/** Remove only allow-listed Chromium shader/code/HTTP caches inside userData, never following links. */
export function purgeTransientChromiumCaches(userDataDir: string, names: readonly string[] = TRANSIENT_CHROMIUM_CACHES): string[] {
  const purged: string[] = []
  try {
    const root = path.resolve(userDataDir)
    if (!fs.existsSync(root)) return purged
    const rootStat = fs.lstatSync(root)
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return purged
    const allowed = new Set<string>(TRANSIENT_CHROMIUM_CACHES)
    for (const name of names) {
      if (!allowed.has(name)) continue
      const target = path.join(root, name)
      try {
        if (!fs.existsSync(target)) continue
        const stat = fs.lstatSync(target)
        if (stat.isSymbolicLink() || !stat.isDirectory()) continue
        fs.rmSync(target, { recursive: true, force: true })
        purged.push(name)
      } catch {
        // Locked cache files are skipped without failing recovery.
      }
    }
  } catch {
    return purged
  }
  return purged
}

/**
 * Tracks startup completion and GPU/renderer crashes across launches so native
 * Chromium GPU fatalities (`0x80000003`) or corrupt shader/code caches self-heal
 * on the next launch even when NSIS reinstalls preserve `%APPDATA%\Fy1Sync`.
 */
export class StartupGuard {
  private readonly root: string
  private readonly file: string
  private readonly now: () => number
  private readonly appVersion: string | undefined
  private state: StartupState
  private booted = false
  private bootDisabled: boolean
  private bootDisableReason: HardwareAccelerationDisableReason | null
  private bootProbing = false
  private bootProbeTrigger: HardwareAccelerationProbeTrigger | null = null
  private crashedThisBoot = false

  constructor(userDataDir: string, private readonly options: StartupGuardOptions = {}) {
    this.root = path.resolve(userDataDir)
    this.file = path.join(this.root, STARTUP_STATE_FILE)
    this.now = options.now ?? Date.now
    this.appVersion = normalizeAppVersion(options.appVersion)
    this.state = readState(this.file, this.now())
    this.bootDisabled = Boolean(this.options.forceDisableGpu || (!this.options.forceHardwareAcceleration && this.state.disableHardwareAcceleration))
    this.bootDisableReason = this.bootDisabled
      ? (this.options.forceDisableGpu ? 'command-line' : (this.state.safeModeReason ?? 'persisted'))
      : null
  }

  snapshot(): StartupState {
    return { ...this.state }
  }

  hardwareAccelerationState(): HardwareAccelerationState {
    const forcedByCommandLine = Boolean(this.options.forceDisableGpu)
    const enabled = !this.bootDisabled
    const persistedSafeMode = this.state.disableHardwareAcceleration
    const safeModeActive = this.bootDisabled && !forcedByCommandLine
    const recoveryPending = !persistedSafeMode && this.state.hardwareAccelerationProbe === 'pending' && this.bootDisabled
    const reason: HardwareAccelerationDisableReason | null = this.bootDisabled
      ? (this.bootDisableReason ?? (forcedByCommandLine ? 'command-line' : 'persisted'))
      : (persistedSafeMode ? (this.state.safeModeReason ?? 'persisted') : null)
    const canRecover = persistedSafeMode || (safeModeActive && !recoveryPending)
    const canRestartToRecover = !forcedByCommandLine && (safeModeActive || recoveryPending)
    return {
      enabled,
      safeModeActive,
      persistedSafeMode,
      reason,
      forcedByCommandLine,
      recoveryPending,
      probing: this.bootProbing,
      probeTrigger: this.bootProbeTrigger,
      canRecover,
      canRestartToRecover,
    }
  }

  beginBoot(): BootDecision {
    if (this.booted) {
      return {
        disableHardwareAcceleration: this.bootDisabled,
        selfHealed: false,
        cachesPurged: [],
        hardwareAccelerationProbe: this.bootProbing,
        probeTrigger: this.bootProbeTrigger,
        disableReason: this.bootDisableReason,
        state: this.snapshot(),
      }
    }
    this.booted = true
    const timestamp = this.now()
    const previous = this.state
    if (this.options.forceHardwareAcceleration) {
      const effectiveDisabled = Boolean(this.options.forceDisableGpu)
      this.bootDisabled = effectiveDisabled
      this.bootDisableReason = effectiveDisabled ? 'command-line' : null
      this.bootProbing = false
      this.bootProbeTrigger = null
      this.state = {
        version: 1,
        uncleanBoots: 0,
        gpuCrashCount: 0,
        rendererCrashCount: 0,
        disableHardwareAcceleration: false,
        lastStage: effectiveDisabled ? 'clean-exit' : 'booting',
        updatedAt: timestamp,
      }
      writeState(this.root, this.file, this.state)
      return {
        disableHardwareAcceleration: this.bootDisabled,
        selfHealed: false,
        cachesPurged: [],
        hardwareAccelerationProbe: false,
        probeTrigger: null,
        disableReason: this.bootDisableReason,
        state: this.snapshot(),
      }
    }

    const interrupted = previous.lastStage === 'booting' || previous.lastStage === 'window-created'
    const uncleanBoots = interrupted ? Math.min(10, previous.uncleanBoots + 1) : previous.uncleanBoots
    const wasActiveProbe = previous.hardwareAccelerationProbe === 'active' && !previous.disableHardwareAcceleration
    const wasPendingProbe = previous.hardwareAccelerationProbe === 'pending' && !previous.disableHardwareAcceleration
    const probeFailed = wasActiveProbe && (interrupted || previous.gpuCrashCount > 0 || previous.rendererCrashCount > 0)

    const crashTriggered = probeFailed
      || previous.gpuCrashCount >= CRASH_THRESHOLD
      || previous.rendererCrashCount >= CRASH_THRESHOLD
      || uncleanBoots >= CRASH_THRESHOLD

    if (this.options.forceDisableGpu && !previous.disableHardwareAcceleration && !crashTriggered) {
      // Command-line/env GPU overrides apply to this launch only: never persist safe mode from
      // this launch itself, never count interrupted software-only launches toward GPU fallback,
      // yet preserve any unsettled crash count from an earlier normal boot and keep any pending
      // recovery probe intact until a normal launch actually tests hardware acceleration.
      this.bootDisabled = true
      this.bootDisableReason = 'command-line'
      this.bootProbing = false
      this.bootProbeTrigger = null
      const preservedProbe = wasPendingProbe || wasActiveProbe ? 'pending' : undefined
      this.state = {
        version: 1,
        uncleanBoots,
        gpuCrashCount: previous.gpuCrashCount,
        rendererCrashCount: previous.rendererCrashCount,
        disableHardwareAcceleration: false,
        ...(previous.lastAppVersion ? { lastAppVersion: previous.lastAppVersion } : {}),
        ...(preservedProbe ? { hardwareAccelerationProbe: preservedProbe } : {}),
        lastStage: previous.lastStage === 'healthy' ? 'healthy' : 'clean-exit',
        updatedAt: timestamp,
      }
      writeState(this.root, this.file, this.state)
      return {
        disableHardwareAcceleration: true,
        selfHealed: false,
        cachesPurged: [],
        hardwareAccelerationProbe: false,
        probeTrigger: null,
        disableReason: 'command-line',
        state: this.snapshot(),
      }
    }

    if (crashTriggered) {
      const crashReason: SafeModeReason = probeFailed
        ? (previous.gpuCrashCount > 0 ? 'gpu-crash' : previous.rendererCrashCount > 0 ? 'renderer-crash' : 'unclean-boot')
        : (previous.gpuCrashCount >= CRASH_THRESHOLD
          ? 'gpu-crash'
          : previous.rendererCrashCount >= CRASH_THRESHOLD
            ? 'renderer-crash'
            : 'unclean-boot')
      const selfHealed = !previous.disableHardwareAcceleration || interrupted || previous.gpuCrashCount > 0 || previous.rendererCrashCount > 0
      const cachesPurged = selfHealed ? purgeTransientChromiumCaches(this.root) : []
      const safeModeReason = previous.disableHardwareAcceleration ? (previous.safeModeReason ?? crashReason) : crashReason
      const disabledAppVersion = this.options.forceDisableGpu
        ? (previous.disabledAppVersion ?? previous.lastAppVersion)
        : (this.appVersion ?? previous.disabledAppVersion ?? previous.lastAppVersion)

      this.bootDisabled = true
      this.bootDisableReason = this.options.forceDisableGpu ? 'command-line' : safeModeReason
      this.bootProbing = false
      this.bootProbeTrigger = null
      const settleUnderCli = Boolean(this.options.forceDisableGpu)
      this.state = {
        version: 1,
        uncleanBoots: settleUnderCli ? 0 : uncleanBoots,
        gpuCrashCount: settleUnderCli ? 0 : previous.gpuCrashCount,
        rendererCrashCount: settleUnderCli ? 0 : previous.rendererCrashCount,
        disableHardwareAcceleration: true,
        safeModeReason,
        ...(disabledAppVersion ? { disabledAppVersion } : {}),
        lastStage: settleUnderCli ? 'clean-exit' : 'booting',
        updatedAt: timestamp,
      }
      writeState(this.root, this.file, this.state)
      return {
        disableHardwareAcceleration: true,
        selfHealed,
        cachesPurged,
        hardwareAccelerationProbe: false,
        probeTrigger: null,
        disableReason: this.bootDisableReason,
        state: this.snapshot(),
      }
    }

    if (previous.disableHardwareAcceleration) {
      const shouldProbeOnUpgrade = Boolean(
        this.appVersion
        && !this.options.forceDisableGpu
        && !interrupted
        && previous.gpuCrashCount === 0
        && previous.rendererCrashCount === 0
        && previous.safeModeReason !== undefined
        && CRASH_SAFE_MODE_REASONS.has(previous.safeModeReason)
        && isVersionUpgrade(previous.disabledAppVersion, this.appVersion),
      )

      if (shouldProbeOnUpgrade) {
        const probeState: StartupState = {
          version: 1,
          uncleanBoots: 0,
          gpuCrashCount: 0,
          rendererCrashCount: 0,
          disableHardwareAcceleration: false,
          ...(this.appVersion ? { lastAppVersion: this.appVersion } : {}),
          hardwareAccelerationProbe: 'active',
          lastStage: 'booting',
          updatedAt: timestamp,
        }
        // Only enable hardware acceleration once the active probe sentinel is durably persisted.
        if (writeState(this.root, this.file, probeState)) {
          const cachesPurged = purgeTransientChromiumCaches(this.root, GPU_SHADER_CACHES)
          this.bootDisabled = false
          this.bootDisableReason = null
          this.bootProbing = true
          this.bootProbeTrigger = 'app-upgrade'
          this.state = probeState
          return {
            disableHardwareAcceleration: false,
            selfHealed: false,
            cachesPurged,
            hardwareAccelerationProbe: true,
            probeTrigger: 'app-upgrade',
            disableReason: null,
            state: this.snapshot(),
          }
        }
      }

      const safeModeReason = previous.safeModeReason ?? 'persisted'
      const disabledAppVersion = this.options.forceDisableGpu
        ? (previous.disabledAppVersion ?? previous.lastAppVersion)
        : (previous.disabledAppVersion ?? this.appVersion)
      this.bootDisabled = true
      this.bootDisableReason = this.options.forceDisableGpu ? 'command-line' : safeModeReason
      this.bootProbing = false
      this.bootProbeTrigger = null
      const settleUnderCli = Boolean(this.options.forceDisableGpu)
      this.state = {
        version: 1,
        uncleanBoots: settleUnderCli ? 0 : uncleanBoots,
        gpuCrashCount: settleUnderCli ? 0 : previous.gpuCrashCount,
        rendererCrashCount: settleUnderCli ? 0 : previous.rendererCrashCount,
        disableHardwareAcceleration: true,
        safeModeReason,
        ...(disabledAppVersion ? { disabledAppVersion } : {}),
        lastStage: settleUnderCli ? 'clean-exit' : 'booting',
        updatedAt: timestamp,
      }
      writeState(this.root, this.file, this.state)
      return {
        disableHardwareAcceleration: true,
        selfHealed: false,
        cachesPurged: [],
        hardwareAccelerationProbe: false,
        probeTrigger: null,
        disableReason: this.bootDisableReason,
        state: this.snapshot(),
      }
    }

    if (wasPendingProbe || wasActiveProbe) {
      // A newly started probe always begins with zeroed crash counters so it judges only this run.
      const probeState: StartupState = {
        version: 1,
        uncleanBoots: wasPendingProbe ? 0 : uncleanBoots,
        gpuCrashCount: wasPendingProbe ? 0 : previous.gpuCrashCount,
        rendererCrashCount: wasPendingProbe ? 0 : previous.rendererCrashCount,
        disableHardwareAcceleration: false,
        ...(this.appVersion ? { lastAppVersion: this.appVersion } : {}),
        hardwareAccelerationProbe: 'active',
        lastStage: 'booting',
        updatedAt: timestamp,
      }
      // Refuse to enter a recovery probe unless the active sentinel is durably persisted.
      if (!writeState(this.root, this.file, probeState)) {
        this.bootDisabled = true
        this.bootDisableReason = 'persisted'
        this.bootProbing = false
        this.bootProbeTrigger = null
        this.state = {
          version: 1,
          uncleanBoots,
          gpuCrashCount: previous.gpuCrashCount,
          rendererCrashCount: previous.rendererCrashCount,
          disableHardwareAcceleration: true,
          safeModeReason: 'persisted',
          ...(this.appVersion ? { disabledAppVersion: this.appVersion } : {}),
          lastStage: 'booting',
          updatedAt: timestamp,
        }
        return {
          disableHardwareAcceleration: true,
          selfHealed: false,
          cachesPurged: [],
          hardwareAccelerationProbe: false,
          probeTrigger: null,
          disableReason: 'persisted',
          state: this.snapshot(),
        }
      }
      const cachesPurged = purgeTransientChromiumCaches(this.root, GPU_SHADER_CACHES)
      this.bootDisabled = false
      this.bootDisableReason = null
      this.bootProbing = true
      this.bootProbeTrigger = 'user-recovery'
      this.state = probeState
      return {
        disableHardwareAcceleration: false,
        selfHealed: false,
        cachesPurged,
        hardwareAccelerationProbe: true,
        probeTrigger: 'user-recovery',
        disableReason: null,
        state: this.snapshot(),
      }
    }

    this.bootDisabled = false
    this.bootDisableReason = null
    this.bootProbing = false
    this.bootProbeTrigger = null
    this.state = {
      version: 1,
      uncleanBoots,
      gpuCrashCount: previous.gpuCrashCount,
      rendererCrashCount: previous.rendererCrashCount,
      disableHardwareAcceleration: false,
      ...(this.appVersion ? { lastAppVersion: this.appVersion } : {}),
      lastStage: 'booting',
      updatedAt: timestamp,
    }
    writeState(this.root, this.file, this.state)

    return {
      disableHardwareAcceleration: false,
      selfHealed: false,
      cachesPurged: [],
      hardwareAccelerationProbe: false,
      probeTrigger: null,
      disableReason: null,
      state: this.snapshot(),
    }
  }

  markWindowCreated(): void {
    if (this.options.forceDisableGpu) return
    if (this.state.lastStage === 'healthy') return
    this.state = { ...this.state, lastStage: 'window-created', updatedAt: this.now() }
    writeState(this.root, this.file, this.state)
  }

  recordGpuCrash(): StartupState {
    this.crashedThisBoot = true
    if (this.options.forceDisableGpu) return this.snapshot()
    const gpuCrashCount = Math.min(10, this.state.gpuCrashCount + 1)
    const threshold = this.bootProbing ? 1 : CRASH_THRESHOLD
    const triggered = gpuCrashCount >= threshold
    const disableHardwareAcceleration = this.state.disableHardwareAcceleration || triggered
    const safeModeReason = this.state.disableHardwareAcceleration
      ? (this.state.safeModeReason ?? 'gpu-crash')
      : (triggered ? 'gpu-crash' : undefined)
    const disabledAppVersion = this.state.disableHardwareAcceleration
      ? (this.state.disabledAppVersion ?? this.appVersion)
      : (triggered ? this.appVersion : undefined)
    if (triggered) this.bootProbing = false
    this.state = {
      version: 1,
      uncleanBoots: this.state.uncleanBoots,
      gpuCrashCount,
      rendererCrashCount: this.state.rendererCrashCount,
      disableHardwareAcceleration,
      ...(disableHardwareAcceleration && safeModeReason ? { safeModeReason } : {}),
      ...(disableHardwareAcceleration && disabledAppVersion ? { disabledAppVersion } : {}),
      ...((this.appVersion ?? this.state.lastAppVersion) ? { lastAppVersion: this.appVersion ?? this.state.lastAppVersion } : {}),
      ...(!disableHardwareAcceleration && this.state.hardwareAccelerationProbe ? { hardwareAccelerationProbe: this.state.hardwareAccelerationProbe } : {}),
      lastStage: this.state.lastStage,
      updatedAt: this.now(),
    }
    writeState(this.root, this.file, this.state)
    return this.snapshot()
  }

  recordRendererCrash(): StartupState {
    this.crashedThisBoot = true
    if (this.options.forceDisableGpu) return this.snapshot()
    const rendererCrashCount = Math.min(10, this.state.rendererCrashCount + 1)
    const threshold = this.bootProbing ? 1 : CRASH_THRESHOLD
    const triggered = rendererCrashCount >= threshold
    const disableHardwareAcceleration = this.state.disableHardwareAcceleration || triggered
    const safeModeReason = this.state.disableHardwareAcceleration
      ? (this.state.safeModeReason ?? 'renderer-crash')
      : (triggered ? 'renderer-crash' : undefined)
    const disabledAppVersion = this.state.disableHardwareAcceleration
      ? (this.state.disabledAppVersion ?? this.appVersion)
      : (triggered ? this.appVersion : undefined)
    if (triggered) this.bootProbing = false
    this.state = {
      version: 1,
      uncleanBoots: this.state.uncleanBoots,
      gpuCrashCount: this.state.gpuCrashCount,
      rendererCrashCount,
      disableHardwareAcceleration,
      ...(disableHardwareAcceleration && safeModeReason ? { safeModeReason } : {}),
      ...(disableHardwareAcceleration && disabledAppVersion ? { disabledAppVersion } : {}),
      ...((this.appVersion ?? this.state.lastAppVersion) ? { lastAppVersion: this.appVersion ?? this.state.lastAppVersion } : {}),
      ...(!disableHardwareAcceleration && this.state.hardwareAccelerationProbe ? { hardwareAccelerationProbe: this.state.hardwareAccelerationProbe } : {}),
      lastStage: this.state.lastStage,
      updatedAt: this.now(),
    }
    writeState(this.root, this.file, this.state)
    return this.snapshot()
  }

  markHealthy(): StartupState {
    // Never mark a boot healthy or erase counters after a GPU/renderer crash occurred during this boot.
    if (this.crashedThisBoot) return this.snapshot()
    // A --disable-gpu launch never verified GPU health; preserve prior normal-boot crash evidence.
    if (this.options.forceDisableGpu) return this.snapshot()
    const probeSucceeded = this.bootProbing && !this.bootDisabled && !this.state.disableHardwareAcceleration
    if (probeSucceeded) this.bootProbing = false
    const preservedProbe = !this.state.disableHardwareAcceleration && !probeSucceeded
      ? this.state.hardwareAccelerationProbe
      : undefined
    this.state = {
      version: 1,
      uncleanBoots: 0,
      gpuCrashCount: 0,
      rendererCrashCount: 0,
      disableHardwareAcceleration: this.state.disableHardwareAcceleration,
      ...(this.state.disableHardwareAcceleration && this.state.safeModeReason ? { safeModeReason: this.state.safeModeReason } : {}),
      ...(this.state.disableHardwareAcceleration && this.state.disabledAppVersion ? { disabledAppVersion: this.state.disabledAppVersion } : {}),
      ...(preservedProbe ? { hardwareAccelerationProbe: preservedProbe } : {}),
      lastStage: 'healthy',
      updatedAt: this.now(),
    }
    writeState(this.root, this.file, this.state)
    return this.snapshot()
  }

  markCleanExit(): StartupState {
    if (this.options.forceDisableGpu) {
      if (this.state.lastStage !== 'booting' && this.state.lastStage !== 'window-created') return this.snapshot()
      this.state = { ...this.state, lastStage: 'clean-exit', updatedAt: this.now() }
      writeState(this.root, this.file, this.state)
      return this.snapshot()
    }
    this.state = {
      ...this.state,
      uncleanBoots: 0,
      lastStage: 'clean-exit',
      updatedAt: this.now(),
    }
    writeState(this.root, this.file, this.state)
    return this.snapshot()
  }

  /**
   * Clear persisted software-rendering safe mode and arm a single-shot hardware
   * acceleration probe for the next launch. Throws if startup-state.json cannot be persisted.
   */
  prepareHardwareAccelerationRecovery(): HardwareAccelerationState {
    const next: StartupState = {
      version: 1,
      uncleanBoots: 0,
      gpuCrashCount: 0,
      rendererCrashCount: 0,
      disableHardwareAcceleration: false,
      hardwareAccelerationProbe: 'pending',
      lastStage: this.state.lastStage === 'clean-exit' ? 'clean-exit' : 'healthy',
      updatedAt: this.now(),
    }
    if (!writeState(this.root, this.file, next)) {
      throw new HardwareAccelerationError('settings-write-failed', '硬件加速恢复设置保存失败，请重试')
    }
    this.state = next
    return this.hardwareAccelerationState()
  }

  /** Used by manual recovery actions before relaunching into software-rendered safe mode. */
  prepareSafeRestart(): string[] {
    const purged = purgeTransientChromiumCaches(this.root)
    const timestamp = this.now()
    this.bootProbing = false
    this.state = {
      version: 1,
      uncleanBoots: 0,
      gpuCrashCount: 0,
      rendererCrashCount: 0,
      disableHardwareAcceleration: true,
      safeModeReason: 'manual-safe-restart',
      ...(this.appVersion ? { disabledAppVersion: this.appVersion } : {}),
      lastStage: 'clean-exit',
      updatedAt: timestamp,
    }
    writeState(this.root, this.file, this.state)
    return purged
  }
}

export interface HardwareAccelerationServiceOptions {
  guard: Pick<StartupGuard, 'hardwareAccelerationState' | 'prepareHardwareAccelerationRecovery'>
  isPrimary?: (senderId: number | undefined) => boolean
  canRestart?: () => boolean
  scheduleRestart: () => void
  onRecovered?: (event: { restart: boolean; state: HardwareAccelerationState }) => void
}

/** Narrow main-process coordinator for reading safe-mode state and triggering recovery. */
export function createHardwareAccelerationService(options: HardwareAccelerationServiceOptions): HardwareAccelerationService {
  let restarting = false
  return {
    get: () => options.guard.hardwareAccelerationState(),
    recover({ restart }, context) {
      if (options.isPrimary && !options.isPrimary(context?.senderId)) {
        throw new HardwareAccelerationError('forbidden', '仅允许主窗口恢复硬件加速')
      }
      if (restarting || (restart && options.canRestart && !options.canRestart())) {
        throw new HardwareAccelerationError('busy', '应用正在退出或重启，请稍候')
      }
      const current = options.guard.hardwareAccelerationState()
      if (restart) {
        if (current.forcedByCommandLine) {
          throw new HardwareAccelerationError('forced-by-command-line', '本次启动由启动参数或环境变量禁用硬件加速，请移除后手动重启')
        }
        if (!current.canRestartToRecover) {
          throw new HardwareAccelerationError('not-needed', '当前未处于需要重启恢复的安全兼容模式')
        }
        const state = options.guard.prepareHardwareAccelerationRecovery()
        restarting = true
        try {
          options.onRecovered?.({ restart: true, state })
          options.scheduleRestart()
        } catch (error) {
          restarting = false
          throw error
        }
        return { state, restarting: true }
      }
      if (!current.canRecover) {
        if (current.recoveryPending) return { state: current, restarting: false }
        if (current.forcedByCommandLine) {
          throw new HardwareAccelerationError('forced-by-command-line', '本次启动由启动参数或环境变量禁用硬件加速，请移除后手动重启')
        }
        throw new HardwareAccelerationError('not-needed', '当前未处于硬件加速安全兼容模式')
      }
      const state = options.guard.prepareHardwareAccelerationRecovery()
      options.onRecovered?.({ restart: false, state })
      return { state, restarting: false }
    },
  }
}
