import { execFile as nodeExecFile } from 'node:child_process'
import { existsSync as nodeExistsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const PLUGIN_PACKAGE_EXTENSION = '.fy'
export const WINDOWS_FY_PROG_ID = 'Fy1Sync.fy'
export const WINDOWS_FY_LEGACY_PROG_ID = 'cn.fy1ng.fy1sync.fy'
export const WINDOWS_FY_ICON_RELATIVE_PATH = path.win32.join('resources', 'icons', 'fy-plugin.ico')
export const WINDOWS_FY_EXT_KEY = 'HKCU\\Software\\Classes\\.fy'
export const WINDOWS_FY_HKLM_EXT_KEY = 'HKLM\\Software\\Classes\\.fy'
export const WINDOWS_FY_OPEN_WITH_KEY = 'HKCU\\Software\\Classes\\.fy\\OpenWithProgids'
export const WINDOWS_FY_PROG_KEY = `HKCU\\Software\\Classes\\${WINDOWS_FY_PROG_ID}`
export const WINDOWS_FY_ICON_KEY = `${WINDOWS_FY_PROG_KEY}\\DefaultIcon`
export const WINDOWS_FY_SHELL_KEY = `${WINDOWS_FY_PROG_KEY}\\shell`
export const WINDOWS_FY_OPEN_KEY = `${WINDOWS_FY_PROG_KEY}\\shell\\open`
export const WINDOWS_FY_CMD_KEY = `${WINDOWS_FY_PROG_KEY}\\shell\\open\\command`

/**
 * Structured, locale- and codepage-independent Windows Registry probe via .NET `RegistryKey`.
 * Distinguishes absent keys/values (`missing`) from security/IO/type errors (`error`) cleanly
 * on any Windows UI language (Chinese GBK, Japanese Shift-JIS, English, etc.).
 */
export const WINDOWS_QUERY_FY_ASSOC_PS_COMMAND = [
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;',
  'function Read-FyDefault([Microsoft.Win32.RegistryKey]$root, [string]$sub) {',
  '  try {',
  '    $k = $root.OpenSubKey($sub, $false);',
  '    if ($null -eq $k) { return @{ status = "missing" } }',
  '    try {',
  '      $v = $k.GetValue("", $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames);',
  '      if ($null -eq $v) { return @{ status = "missing" } }',
  '      $kind = $k.GetValueKind("").ToString();',
  '      if ($kind -ne "String" -and $kind -ne "ExpandString") { return @{ status = "error"; error = "unexpected-kind:$kind" } }',
  '      $s = [string]$v;',
  '      if ([string]::IsNullOrWhiteSpace($s)) { return @{ status = "missing" } }',
  '      return @{ status = "found"; value = $s }',
  '    } finally { $k.Dispose() }',
  '  } catch {',
  '    return @{ status = "error"; error = $_.Exception.Message }',
  '  }',
  '};',
  '@{',
  '  hkcu = Read-FyDefault ([Microsoft.Win32.Registry]::CurrentUser) "Software\\Classes\\.fy";',
  '  hkcuCmd = Read-FyDefault ([Microsoft.Win32.Registry]::CurrentUser) "Software\\Classes\\Fy1Sync.fy\\shell\\open\\command";',
  '  hkcuIcon = Read-FyDefault ([Microsoft.Win32.Registry]::CurrentUser) "Software\\Classes\\Fy1Sync.fy\\DefaultIcon";',
  '  hklm = Read-FyDefault ([Microsoft.Win32.Registry]::LocalMachine) "Software\\Classes\\.fy"',
  '} | ConvertTo-Json -Compress',
].join(' ')

export const WINDOWS_SHELL_NOTIFY_PS_COMMAND =
  'Add-Type -Namespace Fy1Shell -Name Notify -MemberDefinition \'[DllImport("shell32.dll")] public static extern void SHChangeNotify(int e, int f, IntPtr i1, IntPtr i2);\'; [Fy1Shell.Notify]::SHChangeNotify(0x08000000, 0x1000, [IntPtr]::Zero, [IntPtr]::Zero)'

const SWITCHES_WITH_SEPARATE_VALUE = new Set([
  '--user-data-dir',
  '--proxy-server',
  '--log-file',
  '--lang',
])

const MAX_EXTRACTED_PACKAGE_PATHS = 16

function stripOuterQuotes(value: string): string {
  const trimmed = value.trim()
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).trim()
  }
  return trimmed
}

function pathApiFor(platform?: NodeJS.Platform): typeof path {
  if (platform === 'win32') return path.win32
  if (platform) return path.posix
  return path
}

/**
 * Normalizes a `.fy` package path or `file://` URI (e.g. Linux desktop `%U` launches) into an
 * absolute filesystem path, optionally resolving relative paths against `options.cwd`.
 */
export function normalizePluginPackageInput(
  candidate: string,
  options: { cwd?: string; platform?: NodeJS.Platform; allowZip?: boolean } = {},
): string | null {
  const cleaned = stripOuterQuotes(candidate)
  if (!cleaned || /[\x00-\x1f\x7f]/.test(cleaned)) return null
  if (cleaned.startsWith('-')) return null
  const platform = options.platform ?? process.platform
  const pathApi = pathApiFor(options.platform)
  let rawPath = cleaned
  if (/^file:\/\//i.test(cleaned)) {
    try {
      rawPath = fileURLToPath(cleaned, { windows: platform === 'win32' })
    } catch {
      return null
    }
    if (!rawPath || /[\x00-\x1f\x7f]/.test(rawPath)) return null
  }
  const lower = rawPath.toLowerCase()
  const matchedExt = lower.endsWith(PLUGIN_PACKAGE_EXTENSION)
    ? PLUGIN_PACKAGE_EXTENSION
    : (options.allowZip && lower.endsWith('.zip') ? '.zip' : null)
  if (!matchedExt) return null
  const base = pathApi.basename(rawPath)
  if (base.length <= matchedExt.length) return null
  return options.cwd ? pathApi.resolve(options.cwd, rawPath) : pathApi.resolve(rawPath)
}

export function isPluginPackagePath(
  candidate: string,
  options: { platform?: NodeJS.Platform } = {},
): boolean {
  return normalizePluginPackageInput(candidate, options) !== null
}

/**
 * Extracts all deduplicated `.fy` plugin package paths / `file://` URIs passed on launch or via
 * `second-instance` argv in FIFO order (capped at 16). Respects `cwd` and skips switches.
 */
export function extractPluginPackagePathsFromArgv(
  argv: readonly string[],
  options: { packaged?: boolean; cwd?: string; platform?: NodeJS.Platform } = {},
): string[] {
  if (!Array.isArray(argv) || argv.length <= 1) return []
  const platform = options.platform ?? process.platform
  const matches: string[] = []
  const seen = new Set<string>()
  const pushUnique = (resolved: string | null): void => {
    if (!resolved || matches.length >= MAX_EXTRACTED_PACKAGE_PATHS) return
    const key = platform === 'win32' ? resolved.toLowerCase() : resolved
    if (seen.has(key)) return
    seen.add(key)
    matches.push(resolved)
  }

  for (let i = 1; i < argv.length; i++) {
    const raw = argv[i]
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (!trimmed) continue
    if (trimmed === '--') {
      for (let j = i + 1; j < argv.length; j++) {
        const positional = argv[j]
        if (typeof positional === 'string') {
          pushUnique(normalizePluginPackageInput(positional, options))
        }
      }
      break
    }
    if (trimmed.startsWith('-')) {
      if (!trimmed.includes('=') && SWITCHES_WITH_SEPARATE_VALUE.has(trimmed.toLowerCase())) {
        i += 1
      }
      continue
    }
    pushUnique(normalizePluginPackageInput(trimmed, options))
  }
  return matches
}

/** Convenience helper returning the first `.fy` package path in `argv`, or `null`. */
export function extractPluginPackagePathFromArgv(
  argv: readonly string[],
  options: { packaged?: boolean; cwd?: string; platform?: NodeJS.Platform } = {},
): string | null {
  return extractPluginPackagePathsFromArgv(argv, options)[0] ?? null
}

/**
 * Filters positional `.fy` file paths / URIs out of relaunch arguments without disturbing
 * switches or switch values such as `--log-file D:\logs\session.fy` or `--user-data-dir=...`.
 */
export function stripPluginPackageArgs(
  args: readonly string[],
  options: { platform?: NodeJS.Platform } = {},
): string[] {
  const result: string[] = []
  for (let i = 0; i < args.length; i++) {
    const raw = args[i]
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (trimmed === '--') {
      const remaining: string[] = []
      for (let j = i + 1; j < args.length; j++) {
        const positional = args[j]
        if (typeof positional !== 'string') continue
        if (!isPluginPackagePath(positional, options)) {
          remaining.push(positional)
        }
      }
      if (remaining.length > 0) {
        result.push(raw, ...remaining)
      }
      break
    }
    if (trimmed.startsWith('-')) {
      result.push(raw)
      if (!trimmed.includes('=') && SWITCHES_WITH_SEPARATE_VALUE.has(trimmed.toLowerCase()) && i + 1 < args.length) {
        i += 1
        const switchValue = args[i]
        if (typeof switchValue === 'string') result.push(switchValue)
      }
      continue
    }
    if (!isPluginPackagePath(trimmed, options)) {
      result.push(raw)
    }
  }
  return result
}

export type ExecFileAsync = (
  file: string,
  args: readonly string[],
  options: { encoding: 'utf8'; windowsHide: boolean; timeout: number },
) => Promise<{ stdout: string; stderr: string }>

function defaultExecFileAsync(
  file: string,
  args: readonly string[],
  options: { encoding: 'utf8'; windowsHide: boolean; timeout: number },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    nodeExecFile(file, [...args], options, (error, stdout, stderr) => {
      if (error) {
        const enriched = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string }
        if (typeof stdout === 'string' && enriched.stdout === undefined) enriched.stdout = stdout
        if (typeof stderr === 'string' && enriched.stderr === undefined) enriched.stderr = stderr
        reject(enriched)
      } else {
        resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
      }
    })
  })
}

export function windowsRegExePath(env: NodeJS.ProcessEnv = process.env): string {
  const systemRoot = env.SystemRoot
  const root = systemRoot && /^[a-z]:[\\/]/i.test(systemRoot) ? systemRoot : 'C:\\Windows'
  return path.join(root, 'System32', 'reg.exe')
}

export function windowsPowerShellPath(env: NodeJS.ProcessEnv = process.env): string {
  const systemRoot = env.SystemRoot
  const root = systemRoot && /^[a-z]:[\\/]/i.test(systemRoot) ? systemRoot : 'C:\\Windows'
  return path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

export type RegQueryEntry =
  | { readonly status: 'found'; readonly value: string }
  | { readonly status: 'missing' }
  | { readonly status: 'error'; readonly error: string }

export interface FyAssociationRegistryProbe {
  readonly hkcu: RegQueryEntry
  readonly hkcuCmd: RegQueryEntry
  readonly hkcuIcon: RegQueryEntry
  readonly hklm: RegQueryEntry
}

function parseRegQueryEntry(raw: unknown): RegQueryEntry {
  if (!raw || typeof raw !== 'object') {
    return { status: 'error', error: 'malformed-registry-probe-entry' }
  }
  const obj = raw as Record<string, unknown>
  if (obj.status === 'missing') return { status: 'missing' }
  if (obj.status === 'found' && typeof obj.value === 'string' && obj.value.trim()) {
    return { status: 'found', value: obj.value.trim() }
  }
  if (obj.status === 'error') {
    return { status: 'error', error: typeof obj.error === 'string' && obj.error ? obj.error : 'registry-query-error' }
  }
  return { status: 'error', error: 'malformed-registry-probe-entry' }
}

/**
 * Probes HKCU `.fy`, HKCU `Fy1Sync.fy\shell\open\command`, and HKLM `.fy` in one structured
 * UTF-8 JSON call using .NET `Microsoft.Win32.Registry`, avoiding `reg.exe` OEM codepage issues.
 */
export async function probeWindowsFyRegistryState(
  exec: ExecFileAsync = defaultExecFileAsync,
  env: NodeJS.ProcessEnv = process.env,
): Promise<FyAssociationRegistryProbe> {
  const { stdout } = await exec(
    windowsPowerShellPath(env),
    ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_QUERY_FY_ASSOC_PS_COMMAND],
    { encoding: 'utf8', windowsHide: true, timeout: 8_000 },
  )
  const cleaned = stdout.replace(/^\uFEFF/, '').trim()
  const parsed = JSON.parse(cleaned) as Record<string, unknown>
  return {
    hkcu: parseRegQueryEntry(parsed.hkcu),
    hkcuCmd: parseRegQueryEntry(parsed.hkcuCmd),
    hkcuIcon: parseRegQueryEntry(parsed.hkcuIcon),
    hklm: parseRegQueryEntry(parsed.hklm),
  }
}

export function resolveWindowsFyIconLocation(
  execPath: string,
  exists: (target: string) => boolean = nodeExistsSync,
): string {
  const resolvedExec = path.win32.resolve(execPath)
  const dedicatedIcon = path.win32.join(path.win32.dirname(resolvedExec), WINDOWS_FY_ICON_RELATIVE_PATH)
  if (!/[\r\n\0"]/.test(dedicatedIcon) && exists(dedicatedIcon)) {
    return `"${dedicatedIcon}",0`
  }
  return `"${resolvedExec}",0`
}

function isOwnedFyProgId(progId: string): boolean {
  const lower = progId.toLowerCase()
  return lower === WINDOWS_FY_PROG_ID.toLowerCase()
    || lower === WINDOWS_FY_LEGACY_PROG_ID.toLowerCase()
}

export interface EnsureWindowsFyAssociationOptions {
  readonly platform?: NodeJS.Platform
  readonly isPackaged: boolean
  readonly isTestMode: boolean
  readonly isIsolatedUserData: boolean
  readonly execPath: string
  readonly env?: NodeJS.ProcessEnv
  readonly existsSync?: (target: string) => boolean
  readonly exec?: ExecFileAsync
  readonly probeRegistry?: () => Promise<FyAssociationRegistryProbe>
  readonly notifyShell?: () => Promise<void>
}

export type EnsureWindowsFyAssociationResult =
  | { readonly status: 'registered'; readonly progId: string }
  | { readonly status: 'already-registered'; readonly progId: string }
  | { readonly status: 'skipped-platform' | 'skipped-unpackaged' | 'skipped-test-or-isolated' | 'skipped-invalid-exec' }
  | { readonly status: 'skipped-other-handler'; readonly currentProgId: string }
  | { readonly status: 'failed'; readonly error: string }

/**
 * Registers current-user `.fy` file association under `HKCU\Software\Classes` (zero UAC)
 * for packaged Windows builds (covering portable ZIP installs and moved directories).
 * Never runs in dev mode or isolated test profiles, fails closed on registry query errors,
 * and never overrides another existing HKCU or HKLM handler (including `fy_auto_file`).
 */
export async function ensureWindowsFyFileAssociation(
  options: EnsureWindowsFyAssociationOptions,
): Promise<EnsureWindowsFyAssociationResult> {
  const platform = options.platform ?? process.platform
  if (platform !== 'win32') return { status: 'skipped-platform' }
  if (!options.isPackaged) return { status: 'skipped-unpackaged' }
  if (options.isTestMode || options.isIsolatedUserData) return { status: 'skipped-test-or-isolated' }

  const execPath = path.win32.resolve(options.execPath)
  const exists = options.existsSync ?? nodeExistsSync
  if (!execPath.toLowerCase().endsWith('.exe') || /[\r\n\0"]/.test(execPath) || !exists(execPath)) {
    return { status: 'skipped-invalid-exec' }
  }

  const exec = options.exec ?? defaultExecFileAsync
  const regExe = windowsRegExePath(options.env)
  const expectedCommand = `"${execPath}" "%1"`
  const expectedIcon = resolveWindowsFyIconLocation(execPath, exists)

  try {
    const probe = options.probeRegistry
      ? await options.probeRegistry()
      : await probeWindowsFyRegistryState(exec, options.env)

    if (probe.hkcu.status === 'error') {
      return { status: 'failed', error: probe.hkcu.error }
    }
    if (probe.hkcu.status === 'found') {
      if (!isOwnedFyProgId(probe.hkcu.value)) {
        return { status: 'skipped-other-handler', currentProgId: probe.hkcu.value }
      }
      if (probe.hkcu.value.toLowerCase() === WINDOWS_FY_PROG_ID.toLowerCase()) {
        if (probe.hkcuCmd.status === 'error') {
          return { status: 'failed', error: probe.hkcuCmd.error }
        }
        if (probe.hkcuIcon.status === 'error') {
          return { status: 'failed', error: probe.hkcuIcon.error }
        }
        if (probe.hkcuCmd.status === 'found' && probe.hkcuIcon.status === 'found') {
          const normalizedExisting = probe.hkcuCmd.value.trim().toLowerCase()
          const normalizedIcon = probe.hkcuIcon.value.trim().toLowerCase()
          const expectedWithSeparator = `"${execPath}" -- "%1"`.toLowerCase()
          const commandMatches = normalizedExisting === expectedCommand.toLowerCase()
            || normalizedExisting === expectedWithSeparator
          if (commandMatches && normalizedIcon === expectedIcon.toLowerCase()) {
            return { status: 'already-registered', progId: probe.hkcu.value }
          }
        }
      }
    } else {
      if (probe.hklm.status === 'error') {
        return { status: 'failed', error: probe.hklm.error }
      }
      if (probe.hklm.status === 'found' && !isOwnedFyProgId(probe.hklm.value)) {
        return { status: 'skipped-other-handler', currentProgId: probe.hklm.value }
      }
    }

    const regOps: Array<readonly string[]> = [
      ['add', WINDOWS_FY_EXT_KEY, '/ve', '/t', 'REG_SZ', '/d', WINDOWS_FY_PROG_ID, '/f'],
      ['add', WINDOWS_FY_EXT_KEY, '/v', 'Content Type', '/t', 'REG_SZ', '/d', 'application/x-fy1sync-plugin', '/f'],
      ['add', WINDOWS_FY_OPEN_WITH_KEY, '/v', WINDOWS_FY_PROG_ID, '/t', 'REG_SZ', '/d', '', '/f'],
      ['add', WINDOWS_FY_PROG_KEY, '/ve', '/t', 'REG_SZ', '/d', 'Fy1Sync 插件包', '/f'],
      ['add', WINDOWS_FY_ICON_KEY, '/ve', '/t', 'REG_SZ', '/d', expectedIcon, '/f'],
      ['add', WINDOWS_FY_SHELL_KEY, '/ve', '/t', 'REG_SZ', '/d', 'open', '/f'],
      ['add', WINDOWS_FY_OPEN_KEY, '/ve', '/t', 'REG_SZ', '/d', '使用 Fy1Sync 打开', '/f'],
      ['add', WINDOWS_FY_CMD_KEY, '/ve', '/t', 'REG_SZ', '/d', expectedCommand, '/f'],
    ]
    for (const args of regOps) {
      await exec(regExe, args, { encoding: 'utf8', windowsHide: true, timeout: 5_000 })
    }

    const notify = options.notifyShell ?? (async () => {
      try {
        await exec(
          windowsPowerShellPath(options.env),
          ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_SHELL_NOTIFY_PS_COMMAND],
          { encoding: 'utf8', windowsHide: true, timeout: 5_000 },
        )
      } catch {
        // Shell cache refresh is strictly best-effort.
      }
    })
    await notify()
    return { status: 'registered', progId: WINDOWS_FY_PROG_ID }
  } catch (error) {
    return { status: 'failed', error: error instanceof Error ? error.message : String(error) }
  }
}
