import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

export type StartupStage = 'booting' | 'window-created' | 'healthy' | 'clean-exit'

export interface StartupState {
  version: 1
  uncleanBoots: number
  gpuCrashCount: number
  rendererCrashCount: number
  disableHardwareAcceleration: boolean
  disableSandboxFallback: boolean
  sandboxFallbackAttempts: number
  sandboxFallbackVersion?: string
  sandboxFallbackArmedAt?: number
  lastStage: StartupStage
  updatedAt: number
}

export interface BootDecision {
  disableHardwareAcceleration: boolean
  disableSandboxFallback: boolean
  selfHealed: boolean
  cachesPurged: string[]
  state: StartupState
}

export interface StartupGuardOptions {
  forceHardwareAcceleration?: boolean
  forceDisableGpu?: boolean
  forceSandbox?: boolean
  forceNoSandbox?: boolean
  appVersion?: string
  electronVersion?: string
  sandboxFallbackMaxAgeMs?: number
  now?: () => number
}

export const STARTUP_STATE_FILE = 'startup-state.json'
export const WINDOWS_SANDBOX_BREAKPOINT_EXIT_CODE = -2147483645 // 0x80000003 (STATUS_BREAKPOINT)
export const WINDOWS_SANDBOX_BREAKPOINT_EXIT_CODE_UNSIGNED = 0x80000003
export const SANDBOX_FALLBACK_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
const MAX_STATE_BYTES = 4096
const CRASH_THRESHOLD = 2
const MAX_SANDBOX_FALLBACK_ATTEMPTS = 1
const SANDBOX_RELAUNCH_FLAG_RE = /^--(?:enable|no)-sandbox(?:=|$)/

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

/** Build relaunch args with `--no-sandbox` appended once while dropping conflicting `--enable-sandbox`. */
export function buildNoSandboxRelaunchArgs(argv: readonly string[]): string[] {
  const args = argv.slice(1).filter(arg => !SANDBOX_RELAUNCH_FLAG_RE.test(arg))
  args.push('--no-sandbox')
  return args
}

/** Pure transient Chromium cache directories safe to purge without affecting user credentials or settings. */
export const TRANSIENT_CHROMIUM_CACHES = [
  'GPUCache',
  'DawnGraphiteCache',
  'DawnWebGPUCache',
  'GrShaderCache',
  'ShaderCache',
  'Code Cache',
  'Cache',
] as const

const STAGES: ReadonlySet<string> = new Set(['booting', 'window-created', 'healthy', 'clean-exit'])

function defaultState(now: number): StartupState {
  return {
    version: 1,
    uncleanBoots: 0,
    gpuCrashCount: 0,
    rendererCrashCount: 0,
    disableHardwareAcceleration: false,
    disableSandboxFallback: false,
    sandboxFallbackAttempts: 0,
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
    const sandboxFallbackVersion = typeof record.sandboxFallbackVersion === 'string'
      && record.sandboxFallbackVersion.trim().length > 0
      && record.sandboxFallbackVersion.length <= 128
      ? record.sandboxFallbackVersion.trim()
      : undefined
    const sandboxFallbackArmedAt = typeof record.sandboxFallbackArmedAt === 'number'
      && Number.isSafeInteger(record.sandboxFallbackArmedAt)
      && record.sandboxFallbackArmedAt >= 0
      ? record.sandboxFallbackArmedAt
      : undefined
    return {
      version: 1,
      uncleanBoots: clampCounter(record.uncleanBoots),
      gpuCrashCount: clampCounter(record.gpuCrashCount),
      rendererCrashCount: clampCounter(record.rendererCrashCount),
      disableHardwareAcceleration: record.disableHardwareAcceleration === true,
      disableSandboxFallback: record.disableSandboxFallback === true,
      sandboxFallbackAttempts: clampCounter(record.sandboxFallbackAttempts),
      ...(sandboxFallbackVersion ? { sandboxFallbackVersion } : {}),
      ...(sandboxFallbackArmedAt !== undefined ? { sandboxFallbackArmedAt } : {}),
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

function writeState(root: string, file: string, state: StartupState): void {
  let temporary: string | undefined
  let fd: number | undefined
  try {
    if (!fs.existsSync(root)) fs.mkdirSync(root, { recursive: true, mode: 0o700 })
    const rootStat = fs.lstatSync(root)
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return
    if (fs.existsSync(file)) {
      const fileStat = fs.lstatSync(file)
      if (!fileStat.isFile() || fileStat.isSymbolicLink()) return
    }
    temporary = path.join(root, `.startup-state-${randomUUID()}.tmp`)
    fd = fs.openSync(temporary, 'wx', 0o600)
    fs.writeFileSync(fd, JSON.stringify(state) + '\n', 'utf8')
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = undefined
    fs.renameSync(temporary, file)
    temporary = undefined
  } catch {
    // Sentinel persistence is best-effort and must never block startup.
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
  private state: StartupState
  private booted = false

  constructor(userDataDir: string, private readonly options: StartupGuardOptions = {}) {
    this.root = path.resolve(userDataDir)
    this.file = path.join(this.root, STARTUP_STATE_FILE)
    this.now = options.now ?? Date.now
    this.state = readState(this.file, this.now())
  }

  snapshot(): StartupState {
    return { ...this.state }
  }

  private runtimeVersion(): string | undefined {
    const parts = [this.options.appVersion?.trim(), this.options.electronVersion?.trim()].filter((part): part is string => Boolean(part))
    return parts.length > 0 ? parts.join('|') : undefined
  }

  private effectiveSandboxFallback(state: StartupState): boolean {
    if (this.options.forceSandbox) return false
    return Boolean(this.options.forceNoSandbox || state.disableSandboxFallback)
  }

  beginBoot(): BootDecision {
    if (this.booted) {
      return {
        disableHardwareAcceleration: Boolean(this.options.forceDisableGpu || (!this.options.forceHardwareAcceleration && this.state.disableHardwareAcceleration)),
        disableSandboxFallback: this.effectiveSandboxFallback(this.state),
        selfHealed: false,
        cachesPurged: [],
        state: this.snapshot(),
      }
    }
    this.booted = true
    const timestamp = this.now()
    const previous = this.state
    const currentVersion = this.runtimeVersion()
    const maxAgeMs = this.options.sandboxFallbackMaxAgeMs ?? SANDBOX_FALLBACK_MAX_AGE_MS
    const armedAt = previous.sandboxFallbackArmedAt ?? previous.updatedAt
    const versionChanged = Boolean(currentVersion && previous.sandboxFallbackVersion !== currentVersion)
    const ageExpired = maxAgeMs > 0 && timestamp >= armedAt && (timestamp - armedAt) >= maxAgeMs
    const clearSandboxFallback = Boolean(this.options.forceSandbox || (previous.disableSandboxFallback && (versionChanged || ageExpired)))
    const persistedSandboxFallback = clearSandboxFallback ? false : previous.disableSandboxFallback
    const sandboxFallbackAttempts = clearSandboxFallback ? 0 : previous.sandboxFallbackAttempts
    const sandboxFallbackMeta = persistedSandboxFallback
      ? {
          ...(previous.sandboxFallbackVersion || currentVersion ? { sandboxFallbackVersion: previous.sandboxFallbackVersion ?? currentVersion } : {}),
          sandboxFallbackArmedAt: armedAt,
        }
      : {}
    const disableSandboxFallback = this.options.forceSandbox
      ? false
      : Boolean(this.options.forceNoSandbox || persistedSandboxFallback)

    if (this.options.forceHardwareAcceleration) {
      this.state = {
        version: 1,
        uncleanBoots: 0,
        gpuCrashCount: 0,
        rendererCrashCount: 0,
        disableHardwareAcceleration: false,
        disableSandboxFallback: persistedSandboxFallback,
        sandboxFallbackAttempts,
        ...sandboxFallbackMeta,
        lastStage: 'booting',
        updatedAt: timestamp,
      }
      writeState(this.root, this.file, this.state)
      return {
        disableHardwareAcceleration: false,
        disableSandboxFallback,
        selfHealed: false,
        cachesPurged: [],
        state: this.snapshot(),
      }
    }

    const interrupted = previous.lastStage === 'booting' || previous.lastStage === 'window-created'
    const uncleanBoots = interrupted ? Math.min(10, previous.uncleanBoots + 1) : 0
    const crashTriggered = previous.gpuCrashCount >= CRASH_THRESHOLD
      || previous.rendererCrashCount >= CRASH_THRESHOLD
      || uncleanBoots >= CRASH_THRESHOLD
    const selfHealed = crashTriggered && (!previous.disableHardwareAcceleration || interrupted || previous.gpuCrashCount > 0 || previous.rendererCrashCount > 0)
    const cachesPurged = selfHealed ? purgeTransientChromiumCaches(this.root) : []
    const disableHardwareAcceleration = Boolean(this.options.forceDisableGpu || previous.disableHardwareAcceleration || crashTriggered)

    this.state = {
      version: 1,
      uncleanBoots,
      gpuCrashCount: previous.gpuCrashCount,
      rendererCrashCount: previous.rendererCrashCount,
      disableHardwareAcceleration,
      disableSandboxFallback: persistedSandboxFallback,
      sandboxFallbackAttempts,
      ...sandboxFallbackMeta,
      lastStage: 'booting',
      updatedAt: timestamp,
    }
    writeState(this.root, this.file, this.state)

    return {
      disableHardwareAcceleration,
      disableSandboxFallback,
      selfHealed,
      cachesPurged,
      state: this.snapshot(),
    }
  }

  markWindowCreated(): void {
    if (this.state.lastStage === 'healthy') return
    this.state = { ...this.state, lastStage: 'window-created', updatedAt: this.now() }
    writeState(this.root, this.file, this.state)
  }

  recordGpuCrash(): StartupState {
    const gpuCrashCount = Math.min(10, this.state.gpuCrashCount + 1)
    const disableHardwareAcceleration = this.state.disableHardwareAcceleration || gpuCrashCount >= CRASH_THRESHOLD
    this.state = {
      ...this.state,
      gpuCrashCount,
      disableHardwareAcceleration,
      updatedAt: this.now(),
    }
    writeState(this.root, this.file, this.state)
    return this.snapshot()
  }

  recordRendererCrash(): StartupState {
    const rendererCrashCount = Math.min(10, this.state.rendererCrashCount + 1)
    const disableHardwareAcceleration = this.state.disableHardwareAcceleration || rendererCrashCount >= CRASH_THRESHOLD
    this.state = {
      ...this.state,
      rendererCrashCount,
      disableHardwareAcceleration,
      updatedAt: this.now(),
    }
    writeState(this.root, this.file, this.state)
    return this.snapshot()
  }

  /**
   * Arm at most one automatic `--no-sandbox` fallback relaunch when Windows renderer
   * sandbox initialization crashes with `0x80000003` before boot completes, except while
   * a pending frontend hot-update trial bundle is being verified (which must roll back first).
   */
  requestSandboxFallbackRelaunch(signal: RendererGoneSignal & { bootCompleted: boolean; frontendTrial?: boolean }): boolean {
    if (signal.bootCompleted || signal.frontendTrial || !isWindowsSandboxInitCrash(signal)) return false
    if (this.options.forceSandbox || this.options.forceNoSandbox) return false
    if (this.state.disableSandboxFallback || this.state.sandboxFallbackAttempts >= MAX_SANDBOX_FALLBACK_ATTEMPTS) {
      return false
    }
    const timestamp = this.now()
    const version = this.runtimeVersion()
    this.state = {
      ...this.state,
      disableSandboxFallback: true,
      sandboxFallbackAttempts: Math.min(10, this.state.sandboxFallbackAttempts + 1),
      ...(version ? { sandboxFallbackVersion: version } : {}),
      sandboxFallbackArmedAt: timestamp,
      lastStage: 'clean-exit',
      updatedAt: timestamp,
    }
    writeState(this.root, this.file, this.state)
    return true
  }

  /**
   * Decide whether a persisted Windows sandbox fallback requires a single process relaunch
   * with `--no-sandbox` on `process.argv` before Chromium starts child processes.
   */
  shouldRelaunchForPersistedSandboxFallback(context: {
    platform: NodeJS.Platform
    argv: readonly string[]
    e2e?: boolean
  }): boolean {
    if (context.platform !== 'win32' || context.e2e) return false
    if (this.options.forceSandbox || this.options.forceNoSandbox) return false
    if (!this.state.disableSandboxFallback) return false
    return !context.argv.includes('--no-sandbox')
  }

  markHealthy(): StartupState {
    this.state = {
      ...this.state,
      uncleanBoots: 0,
      gpuCrashCount: 0,
      rendererCrashCount: 0,
      lastStage: 'healthy',
      updatedAt: this.now(),
    }
    writeState(this.root, this.file, this.state)
    return this.snapshot()
  }

  markCleanExit(): StartupState {
    this.state = {
      ...this.state,
      uncleanBoots: 0,
      lastStage: 'clean-exit',
      updatedAt: this.now(),
    }
    writeState(this.root, this.file, this.state)
    return this.snapshot()
  }

  /** Used by manual recovery actions before relaunching into software-rendered safe mode. */
  prepareSafeRestart(options: { disableSandboxFallback?: boolean } = {}): string[] {
    const purged = purgeTransientChromiumCaches(this.root)
    const timestamp = this.now()
    const version = this.runtimeVersion()
    const disableSandboxFallback = this.options.forceSandbox
      ? false
      : Boolean(options.disableSandboxFallback || this.state.disableSandboxFallback)
    this.state = {
      version: 1,
      uncleanBoots: 0,
      gpuCrashCount: 0,
      rendererCrashCount: 0,
      disableHardwareAcceleration: true,
      disableSandboxFallback,
      sandboxFallbackAttempts: disableSandboxFallback ? Math.max(1, this.state.sandboxFallbackAttempts) : this.state.sandboxFallbackAttempts,
      ...(disableSandboxFallback
        ? {
            ...(version || this.state.sandboxFallbackVersion ? { sandboxFallbackVersion: version ?? this.state.sandboxFallbackVersion } : {}),
            sandboxFallbackArmedAt: this.state.sandboxFallbackArmedAt ?? timestamp,
          }
        : {}),
      lastStage: 'clean-exit',
      updatedAt: timestamp,
    }
    writeState(this.root, this.file, this.state)
    return purged
  }
}
