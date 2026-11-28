import fs from 'node:fs/promises'
import path from 'node:path'
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import type { BrowserImportCloseResult } from './browserImportContracts'
import type { DiscoveredBrowserProfile } from './browserProfiles'
import { BrowserImportError, importAbort } from './browserImportError'
import { powershellEnvironment } from './privateStorage'

export interface BrowserProcessTarget {
  imageName: 'msedge.exe' | 'chrome.exe' | 'brave.exe' | 'vivaldi.exe' | 'opera.exe' | 'firefox.exe'
  requiredPathFragment?: string
  excludedPathFragments?: readonly string[]
  chromeProduct?: 'chrome' | 'chromium'
  expectedUserDataDir?: string
  expectedProfileDir?: string
}

export type BrowserCloseFunction = (profile: DiscoveredBrowserProfile, signal: AbortSignal) => Promise<BrowserImportCloseResult>

export interface BrowserCloserOptions {
  platform?: NodeJS.Platform
  spawn?: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess
  waitForUnlock?: (database: string, signal: AbortSignal) => Promise<void>
  gracefulTimeoutMs?: number
  backgroundFlushGraceMs?: number
  forceTimeoutMs?: number
  timeoutMs?: number
}

const EDGE_NON_STABLE = ['\\microsoft\\edge beta\\', '\\microsoft\\edge dev\\', '\\microsoft\\edge sxs\\'] as const
const CHROME_NON_STABLE = ['\\google\\chrome beta\\', '\\google\\chrome dev\\', '\\google\\chrome sxs\\'] as const
const BRAVE_NON_STABLE = ['\\bravesoftware\\brave-browser-beta\\', '\\bravesoftware\\brave-browser-nightly\\'] as const
const VIVALDI_NON_STABLE = ['\\vivaldi snapshot\\'] as const
const OPERA_NON_STABLE = ['\\opera gx\\', '\\opera beta\\', '\\opera developer\\'] as const

const CHANNEL_TARGETS: Record<string, Omit<BrowserProcessTarget, 'chromeProduct' | 'expectedUserDataDir' | 'expectedProfileDir'>> = {
  'Microsoft Edge': { imageName: 'msedge.exe', excludedPathFragments: EDGE_NON_STABLE },
  'Microsoft Edge Beta': { imageName: 'msedge.exe', requiredPathFragment: '\\microsoft\\edge beta\\' },
  'Microsoft Edge Dev': { imageName: 'msedge.exe', requiredPathFragment: '\\microsoft\\edge dev\\' },
  'Microsoft Edge Canary': { imageName: 'msedge.exe', requiredPathFragment: '\\microsoft\\edge sxs\\' },
  'Google Chrome': { imageName: 'chrome.exe', excludedPathFragments: CHROME_NON_STABLE },
  'Google Chrome Beta': { imageName: 'chrome.exe', requiredPathFragment: '\\google\\chrome beta\\' },
  'Google Chrome Dev': { imageName: 'chrome.exe', requiredPathFragment: '\\google\\chrome dev\\' },
  'Google Chrome Canary': { imageName: 'chrome.exe', requiredPathFragment: '\\google\\chrome sxs\\' },
  'Brave': { imageName: 'brave.exe', excludedPathFragments: BRAVE_NON_STABLE },
  'Brave Beta': { imageName: 'brave.exe', requiredPathFragment: '\\bravesoftware\\brave-browser-beta\\' },
  'Brave Nightly': { imageName: 'brave.exe', requiredPathFragment: '\\bravesoftware\\brave-browser-nightly\\' },
  'Chromium': { imageName: 'chrome.exe' },
  'Vivaldi': { imageName: 'vivaldi.exe', excludedPathFragments: VIVALDI_NON_STABLE },
  'Vivaldi Snapshot': { imageName: 'vivaldi.exe', requiredPathFragment: '\\vivaldi snapshot\\' },
  'Opera': { imageName: 'opera.exe', excludedPathFragments: OPERA_NON_STABLE },
  'Opera GX': { imageName: 'opera.exe', requiredPathFragment: '\\opera gx\\' },
  'Mozilla Firefox': { imageName: 'firefox.exe' },
}

export function normalizeWindowsPath(value: string): string {
  const cleaned = value.trim().replace(/^"+|"+$/g, '').replace(/\//g, '\\')
  if (!cleaned) return ''
  return path.win32.normalize(cleaned).replace(/\\+$/, '').toLowerCase()
}

export function resolveBrowserProcessTarget(
  profile: Pick<DiscoveredBrowserProfile, 'browser' | 'browserName' | 'directory' | 'localState'>,
): BrowserProcessTarget | null {
  const base = CHANNEL_TARGETS[profile.browserName]
  if (!base) return null
  if (profile.browser === 'firefox') {
    const expectedProfileDir = normalizeWindowsPath(profile.directory)
    return {
      ...base,
      ...(expectedProfileDir && expectedProfileDir !== '.' ? { expectedProfileDir } : {}),
    }
  }
  const userDataDir = profile.localState ? path.win32.dirname(profile.localState) : path.win32.dirname(profile.directory)
  return {
    ...base,
    ...(profile.browser === 'chrome' || profile.browser === 'chromium' ? { chromeProduct: profile.browser } : {}),
    ...(userDataDir && userDataDir !== '.' ? { expectedUserDataDir: normalizeWindowsPath(userDataDir) } : {}),
  }
}

const CLOSE_BROWSER_SCRIPT = String.raw`
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class BrowserCloseNative {
    private delegate bool EnumWindowsCallback(IntPtr window, IntPtr state);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool EnumWindows(EnumWindowsCallback callback, IntPtr state);
    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr window, out int processId);
    [DllImport("shell32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern IntPtr CommandLineToArgvW(string commandLine, out int count);
    [DllImport("kernel32.dll")]
    private static extern IntPtr LocalFree(IntPtr memory);

    public static bool HasVisibleWindow(int[] processIds) {
        // An owned dialog may be visible even when MainWindowHandle is zero.
        var targets = new HashSet<int>(processIds);
        bool found = false;
        bool completed = EnumWindows((window, state) => {
            int processId;
            if (IsWindowVisible(window) && GetWindowThreadProcessId(window, out processId) != 0
                && targets.Contains(processId)) found = true;
            return true;
        }, IntPtr.Zero);
        if (!completed) throw new Win32Exception(Marshal.GetLastWin32Error());
        return found;
    }

    public static string[] ParseCommandLine(string commandLine) {
        int count;
        IntPtr argv = CommandLineToArgvW(commandLine, out count);
        if (argv == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
        try {
            var args = new string[count];
            for (int i = 0; i < count; i++) {
                args[i] = Marshal.PtrToStringUni(Marshal.ReadIntPtr(argv, i * IntPtr.Size));
            }
            return args;
        } finally {
            LocalFree(argv);
        }
    }
}
'@

function Normalize-PathValue([string]$value) {
  if ([string]::IsNullOrWhiteSpace($value)) { return '' }
  $trimmed = $value.Trim().Trim('"').Replace('/', '\')
  if ([string]::IsNullOrWhiteSpace($trimmed)) { return '' }
  try {
    if ([System.IO.Path]::IsPathRooted($trimmed)) {
      return [System.IO.Path]::GetFullPath($trimmed).TrimEnd('\').ToLowerInvariant()
    }
  } catch {
    # Fall through to lexical normalization for malformed paths.
  }
  return $trimmed.TrimEnd('\').ToLowerInvariant()
}

function Get-UserDataDir([string]$commandLine) {
  if ([string]::IsNullOrWhiteSpace($commandLine)) { return $null }
  $arguments = [BrowserCloseNative]::ParseCommandLine($commandLine)
  for ($i = $arguments.Length - 1; $i -gt 0; $i--) {
    $argument = $arguments[$i]
    if ($argument.StartsWith('--user-data-dir=', [StringComparison]::OrdinalIgnoreCase)) {
      return Normalize-PathValue $argument.Substring('--user-data-dir='.Length)
    }
    if ($argument -ieq '--user-data-dir' -and $i + 1 -lt $arguments.Length) {
      return Normalize-PathValue $arguments[$i + 1]
    }
  }
  return $null
}

function Get-FirefoxProfileDir([string]$commandLine) {
  if ([string]::IsNullOrWhiteSpace($commandLine)) { return $null }
  $arguments = [BrowserCloseNative]::ParseCommandLine($commandLine)
  for ($i = $arguments.Length - 1; $i -gt 0; $i--) {
    $argument = $arguments[$i]
    if ($argument -match '^--?profile=(.*)$') { return Normalize-PathValue $Matches[1] }
    if ($argument -match '^--?profile$' -and $i + 1 -lt $arguments.Length) {
      return Normalize-PathValue $arguments[$i + 1]
    }
  }
  return $null
}

function Get-BrowserProcesses {
  $searcher = New-Object System.Management.ManagementObjectSearcher("SELECT ProcessId, ParentProcessId, ExecutablePath, CommandLine FROM Win32_Process WHERE Name = '$image' AND SessionId = $sessionId")
  try {
    foreach ($item in $searcher.Get()) {
      [pscustomobject]@{
        ProcessId = [int]$item['ProcessId']
        ParentId = [int]$item['ParentProcessId']
        Path = [string]$item['ExecutablePath']
        Cmd = [string]$item['CommandLine']
      }
    }
  } finally {
    $searcher.Dispose()
  }
}

function Get-ExecutableVersion([string]$executable) {
  try { return [System.Diagnostics.FileVersionInfo]::GetVersionInfo($executable) }
  catch { return $null }
}

function Get-ChromeProduct([string]$executable) {
  $normalized = Normalize-PathValue $executable
  if (-not $normalized) { return $null }
  if (-not $productCache.ContainsKey($normalized)) {
    $version = Get-ExecutableVersion $executable
    $product = ([string]$version.ProductName).Trim()
    $company = ([string]$version.CompanyName).Trim()
    $productCache[$normalized] = if ($product -eq 'Chromium') { 'chromium' }
      elseif ($product -match '^Google Chrome(?: Beta| Dev| Canary)?$') { 'chrome' }
      elseif ($product -in @('', 'Chrome')) {
        if ($company -match '^(?:The )?Chromium Authors$') { 'chromium' }
        elseif ($company -match '^Google (?:LLC|Inc\.?)$') { 'chrome' }
        elseif (-not $company) {
          if ($normalized -match '\\google\\chrome(?: beta| dev| sxs)?\\application\\chrome\.exe$') { 'chrome' }
          elseif ($normalized -match '\\chromium\\application\\chrome\.exe$') { 'chromium' }
        }
      }
  }
  return $productCache[$normalized]
}

function Has-VisibleWindow([int[]]$pids) {
  return [BrowserCloseNative]::HasVisibleWindow($pids)
}

$req = ([Console]::In.ReadToEnd()) | ConvertFrom-Json
$image = [string]$req.imageName
if ($image -notin @('msedge.exe', 'chrome.exe', 'brave.exe', 'vivaldi.exe', 'opera.exe', 'firefox.exe')) { throw 'Invalid browser image' }
$requiredFragment = if ($req.requiredPathFragment) { [string]$req.requiredPathFragment } else { $null }
$excludedFragments = @()
if ($req.excludedPathFragments) { $excludedFragments = @($req.excludedPathFragments | ForEach-Object { [string]$_ }) }
$expectedUserDataDir = if ($req.expectedUserDataDir) { Normalize-PathValue ([string]$req.expectedUserDataDir) } else { $null }
$expectedProfileDir = if ($req.expectedProfileDir) { Normalize-PathValue ([string]$req.expectedProfileDir) } else { $null }
$chromeProduct = [string]$req.chromeProduct
if ($image -eq 'chrome.exe' -and $chromeProduct -notin @('chrome', 'chromium')) { throw 'Invalid Chrome product' }
$productCache = @{}
$gracefulTimeoutMs = if ($req.gracefulTimeoutMs) { [int]$req.gracefulTimeoutMs } else { 5000 }
$backgroundFlushGraceMs = if ($req.backgroundFlushGraceMs) { [int]$req.backgroundFlushGraceMs } else { 2500 }
$forceTimeoutMs = if ($req.forceTimeoutMs) { [int]$req.forceTimeoutMs } else { 3000 }
$sessionId = (Get-Process -Id $PID).SessionId

function Get-TargetPids {
  $rows = @(Get-BrowserProcesses)
  $excludedPids = New-Object 'System.Collections.Generic.HashSet[int]'
  if ($expectedUserDataDir) {
    foreach ($row in $rows) {
      $dir = Get-UserDataDir $row.Cmd
      if ($null -ne $dir -and $dir -ne $expectedUserDataDir) {
        [void]$excludedPids.Add($row.ProcessId)
      }
    }
  }
  if ($expectedProfileDir) {
    foreach ($row in $rows) {
      $dir = Get-FirefoxProfileDir $row.Cmd
      if ($null -ne $dir -and $dir -ne $expectedProfileDir) {
        [void]$excludedPids.Add($row.ProcessId)
      }
    }
  }
  if ($excludedPids.Count -gt 0) {
    $changed = $true
    while ($changed) {
      $changed = $false
      foreach ($row in $rows) {
        if (-not $excludedPids.Contains($row.ProcessId) -and $excludedPids.Contains($row.ParentId)) {
          [void]$excludedPids.Add($row.ProcessId)
          $changed = $true
        }
      }
    }
  }

  $matched = @()
  foreach ($row in $rows) {
    if ($excludedPids.Contains($row.ProcessId)) { continue }
    if ($chromeProduct -and (Get-ChromeProduct $row.Path) -ne $chromeProduct) { continue }
    $executable = Normalize-PathValue $row.Path
    if ($executable) {
      if ($requiredFragment -and $executable.IndexOf($requiredFragment, [System.StringComparison]::Ordinal) -lt 0) { continue }
      $isExcluded = $false
      foreach ($frag in $excludedFragments) {
        if ($executable.IndexOf($frag, [System.StringComparison]::Ordinal) -ge 0) { $isExcluded = $true; break }
      }
      if ($isExcluded) { continue }
    } elseif ($requiredFragment) {
      continue
    }
    $matched += $row.ProcessId
  }
  return @($matched)
}

$initial = @(Get-TargetPids)
if ($initial.Count -eq 0) {
  @{ status = 'not-running'; initialCount = 0; remainingCount = 0 } | ConvertTo-Json -Compress
  exit 0
}

$hadWindow = Has-VisibleWindow $initial
foreach ($id in $initial) {
  $proc = Get-Process -Id $id -ErrorAction SilentlyContinue
  if ($proc -and $proc.MainWindowHandle -ne [IntPtr]::Zero) {
    $hadWindow = $true
    $null = $proc.CloseMainWindow()
  }
}

$remaining = $initial
if ($hadWindow) {
  $windowsGoneAt = -1
  $graceWatch = [System.Diagnostics.Stopwatch]::StartNew()
  while ($graceWatch.ElapsedMilliseconds -lt $gracefulTimeoutMs) {
    Start-Sleep -Milliseconds 200
    $remaining = @(Get-TargetPids)
    if ($remaining.Count -eq 0) {
      @{ status = 'closed'; initialCount = $initial.Count; remainingCount = 0 } | ConvertTo-Json -Compress
      exit 0
    }
    if (Has-VisibleWindow $remaining) {
      $windowsGoneAt = -1
    } else {
      if ($windowsGoneAt -lt 0) { $windowsGoneAt = $graceWatch.ElapsedMilliseconds }
      elseif (($graceWatch.ElapsedMilliseconds - $windowsGoneAt) -ge 500) { break }
    }
  }
}

$remaining = @(Get-TargetPids)
if ($remaining.Count -eq 0) {
  @{ status = 'closed'; initialCount = $initial.Count; remainingCount = 0 } | ConvertTo-Json -Compress
  exit 0
}

# Never force-kill processes that still own a visible window (e.g. unsaved-work beforeunload prompts).
if (Has-VisibleWindow $remaining) {
  @{ status = 'window-open'; initialCount = $initial.Count; remainingCount = $remaining.Count } | ConvertTo-Json -Compress
  exit 0
}

# Allow windowless background processes enough time to flush SQLite WAL / LevelDB journals before stopping tray helpers.
$flushWatch = [System.Diagnostics.Stopwatch]::StartNew()
while ($flushWatch.ElapsedMilliseconds -lt $backgroundFlushGraceMs) {
  Start-Sleep -Milliseconds 200
  $remaining = @(Get-TargetPids)
  if ($remaining.Count -eq 0) {
    @{ status = 'closed'; initialCount = $initial.Count; remainingCount = 0 } | ConvertTo-Json -Compress
    exit 0
  }
  if (Has-VisibleWindow $remaining) {
    @{ status = 'window-open'; initialCount = $initial.Count; remainingCount = $remaining.Count } | ConvertTo-Json -Compress
    exit 0
  }
}

$remaining = @(Get-TargetPids)
if ($remaining.Count -eq 0) {
  @{ status = 'closed'; initialCount = $initial.Count; remainingCount = 0 } | ConvertTo-Json -Compress
  exit 0
}
if (Has-VisibleWindow $remaining) {
  @{ status = 'window-open'; initialCount = $initial.Count; remainingCount = $remaining.Count } | ConvertTo-Json -Compress
  exit 0
}

foreach ($id in $remaining) {
  if ($id -notin $initial) { continue }
  $proc = Get-Process -Id $id -ErrorAction SilentlyContinue
  if (-not $proc) { continue }
  if (Has-VisibleWindow $remaining) {
    @{ status = 'window-open'; initialCount = $initial.Count; remainingCount = $remaining.Count } | ConvertTo-Json -Compress
    exit 0
  }
  Stop-Process -InputObject $proc -Force -ErrorAction SilentlyContinue
}

$forceWatch = [System.Diagnostics.Stopwatch]::StartNew()
while ($forceWatch.ElapsedMilliseconds -lt $forceTimeoutMs) {
  Start-Sleep -Milliseconds 200
  $remaining = @(Get-TargetPids)
  if ($remaining.Count -eq 0) {
    @{ status = 'closed'; initialCount = $initial.Count; remainingCount = 0 } | ConvertTo-Json -Compress
    exit 0
  }
}

@{ status = 'failed'; initialCount = $initial.Count; remainingCount = $remaining.Count } | ConvertTo-Json -Compress
`

const ENCODED_CLOSE_SCRIPT = Buffer.from(CLOSE_BROWSER_SCRIPT, 'utf16le').toString('base64')

function delay(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(new BrowserImportError('browser-import-cancelled')); return }
    const onAbort = () => { clearTimeout(timer); reject(new BrowserImportError('browser-import-cancelled')) }
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve() }, milliseconds)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

async function defaultWaitForUnlock(database: string, signal: AbortSignal): Promise<void> {
  const deadline = Date.now() + 1500
  while (true) {
    importAbort(signal)
    try {
      const handle = await fs.open(database, 'r')
      await handle.close()
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') return
      if (Date.now() >= deadline) throw new BrowserImportError('browser-import-close-failed')
      await delay(150, signal)
    }
  }
}

/** Closes the Windows browser channel matching a discovered profile, gracefully first and never force-killing visible windows. */
export function browserCloser(options: BrowserCloserOptions = {}): BrowserCloseFunction {
  const platform = options.platform ?? process.platform
  const spawnProcess = options.spawn ?? spawn
  const waitForUnlock = options.waitForUnlock ?? defaultWaitForUnlock
  const gracefulTimeoutMs = options.gracefulTimeoutMs ?? 5000
  const backgroundFlushGraceMs = options.backgroundFlushGraceMs ?? 2500
  const forceTimeoutMs = options.forceTimeoutMs ?? 3000
  const timeoutMs = options.timeoutMs ?? 20_000

  return async (profile, signal) => {
    importAbort(signal)
    if (platform !== 'win32') throw new BrowserImportError('browser-import-unsupported')
    const target = resolveBrowserProcessTarget(profile)
    if (!target) throw new BrowserImportError('browser-import-close-failed')

    const executable = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const status = await new Promise<BrowserImportCloseResult['status']>((resolve, reject) => {
      const child = spawnProcess(executable, ['-NoProfile', '-NonInteractive', '-EncodedCommand', ENCODED_CLOSE_SCRIPT], {
        shell: false,
        windowsHide: true,
        env: powershellEnvironment(),
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      let stdout = ''
      let settled = false
      const finish = (error?: BrowserImportError, value?: BrowserImportCloseResult['status']) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        if (error) { child.kill(); reject(error) }
        else resolve(value!)
      }
      const onAbort = () => finish(new BrowserImportError('browser-import-cancelled'))
      const timer = setTimeout(() => finish(new BrowserImportError('browser-import-close-failed')), timeoutMs)
      signal.addEventListener('abort', onAbort, { once: true })
      child.stderr?.resume()
      child.stdin?.on('error', () => {})
      child.stdout?.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8')
        if (stdout.length > 8192) finish(new BrowserImportError('browser-import-close-failed'))
      })
      child.once('error', () => finish(new BrowserImportError('browser-import-close-failed')))
      child.once('close', code => {
        if (settled) return
        if (code !== 0) { finish(new BrowserImportError('browser-import-close-failed')); return }
        try {
          const parsed = JSON.parse(stdout.trim()) as { status?: unknown }
          if (parsed.status === 'closed' || parsed.status === 'not-running' || parsed.status === 'window-open') finish(undefined, parsed.status)
          else finish(new BrowserImportError('browser-import-close-failed'))
        } catch {
          finish(new BrowserImportError('browser-import-close-failed'))
        }
      })
      if (signal.aborted) { onAbort(); return }
      const payload = JSON.stringify({
        imageName: target.imageName,
        requiredPathFragment: target.requiredPathFragment ?? null,
        excludedPathFragments: target.excludedPathFragments ?? [],
        chromeProduct: target.chromeProduct ?? null,
        expectedUserDataDir: target.expectedUserDataDir ?? null,
        expectedProfileDir: target.expectedProfileDir ?? null,
        gracefulTimeoutMs,
        backgroundFlushGraceMs,
        forceTimeoutMs,
      })
      child.stdin?.end(payload, 'utf8')
    })

    importAbort(signal)
    if (status === 'closed' && profile.browser !== 'firefox') {
      await waitForUnlock(profile.database, signal)
    }
    importAbort(signal)
    return { status, browserName: profile.browserName }
  }
}
