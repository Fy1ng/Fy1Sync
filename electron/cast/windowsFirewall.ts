import { execFile } from 'node:child_process'
import path from 'node:path'

export const CAST_FIREWALL_RULE_NAME = 'Fy1Sync LAN Cast'
export const DEFAULT_CAST_FIREWALL_PORT_RANGE = '49152-65535'
export const CAST_FIREWALL_REMOTE_SUBNETS = [
  'LocalSubnet',
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '169.254.0.0/16',
] as const

export interface CastFirewallStatus {
  supported: boolean
  ruleExists: boolean
  programMatches: boolean
}

export interface FirewallExecResult {
  code: number
  stdout: string
  stderr: string
}

export type FirewallRunner = (file: string, args: string[], timeoutMs: number) => Promise<FirewallExecResult>

interface FirewallRuleRecord {
  program?: string | null
  protocol?: string | null
  localPort?: string | string[] | null
  remoteAddress?: string | string[] | null
  enabled?: string | boolean | null
  action?: string | null
  direction?: string | null
}

function defaultRun(file: string, args: string[], timeoutMs: number): Promise<FirewallExecResult> {
  return new Promise(resolve => {
    execFile(file, args, {
      windowsHide: true,
      timeout: timeoutMs,
      maxBuffer: 512 * 1024,
      encoding: 'utf8',
    }, (error, stdout, stderr) => {
      const code = error && typeof (error as { code?: unknown }).code === 'number'
        ? Number((error as { code?: unknown }).code)
        : error ? 1 : 0
      resolve({
        code,
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? ''),
      })
    })
  })
}

function validateWindowsExecutablePath(execPath: string): string {
  const normalized = path.win32.resolve(execPath)
  // Allow valid NTFS characters including Unicode/Chinese and single quotes (`'`);
  // reject control characters and characters invalid in Windows filenames/paths.
  const withoutDrive = normalized.slice(3)
  if (
    !/^[A-Za-z]:\\/.test(normalized)
    || /[\r\n\0"<>|?*]/.test(withoutDrive)
    || !normalized.toLowerCase().endsWith('.exe')
  ) {
    throw new Error('无效的 Windows 程序路径，无法配置防火墙规则')
  }
  return normalized
}

function validatePortSpec(port?: number): string {
  if (port === undefined) return DEFAULT_CAST_FIREWALL_PORT_RANGE
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('无效的防火墙端口配置')
  }
  return String(port)
}

function psSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`
}

function powershellBinary(): string {
  const root = process.env.SystemRoot || 'C:\\Windows'
  return path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

export function encodePowerShellUtf16(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64')
}

function utf8Prelude(): string[] {
  return [
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    '$OutputEncoding = [System.Text.Encoding]::UTF8',
  ]
}

export function buildStatusQueryScript(): string {
  return [
    ...utf8Prelude(),
    '$ErrorActionPreference = "Stop"',
    `$ruleName = ${psSingleQuote(CAST_FIREWALL_RULE_NAME)}`,
    '$rules = @(Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue)',
    'if ($rules.Count -eq 0) { Write-Output "[]"; exit 0 }',
    '$out = foreach ($r in $rules) {',
    '  $app = Get-NetFirewallApplicationFilter -AssociatedNetFirewallRule $r -ErrorAction SilentlyContinue',
    '  $port = Get-NetFirewallPortFilter -AssociatedNetFirewallRule $r -ErrorAction SilentlyContinue',
    '  $addr = Get-NetFirewallAddressFilter -AssociatedNetFirewallRule $r -ErrorAction SilentlyContinue',
    '  [pscustomobject]@{',
    '    program = if ($app) { $app.Program } else { $null }',
    '    protocol = if ($port) { $port.Protocol } else { $null }',
    '    localPort = if ($port) { $port.LocalPort } else { $null }',
    '    remoteAddress = if ($addr) { @($addr.RemoteAddress) } else { @() }',
    '    enabled = [string]$r.Enabled',
    '    action = [string]$r.Action',
    '    direction = [string]$r.Direction',
    '  }',
    '}',
    'ConvertTo-Json -InputObject @($out) -Compress -Depth 4',
    'exit 0',
  ].join('\n')
}

export function buildElevatedAllowScript(execPath: string, options: { port?: number } = {}): string {
  const safeExe = validateWindowsExecutablePath(execPath)
  const localPort = validatePortSpec(options.port)
  const remoteList = CAST_FIREWALL_REMOTE_SUBNETS.map(subnet => psSingleQuote(subnet)).join(', ')
  return [
    ...utf8Prelude(),
    '$ErrorActionPreference = "Stop"',
    `$ruleName = ${psSingleQuote(CAST_FIREWALL_RULE_NAME)}`,
    `$exe = ${psSingleQuote(safeExe)}`,
    `$localPort = ${psSingleQuote(localPort)}`,
    `$remoteSubnets = @(${remoteList})`,
    'Remove-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue | Out-Null',
    'New-NetFirewallRule -DisplayName $ruleName -Direction Inbound -Action Allow -Enabled True -Program $exe -Protocol TCP -LocalPort $localPort -RemoteAddress $remoteSubnets -Profile @(\'Private\', \'Public\') -Description \'Allow Fy1Sync LAN Cast (LAN TCP only)\' | Out-Null',
    'exit 0',
  ].join('\n')
}

export function buildElevatedRemoveScript(): string {
  return [
    ...utf8Prelude(),
    '$ErrorActionPreference = "Stop"',
    `$ruleName = ${psSingleQuote(CAST_FIREWALL_RULE_NAME)}`,
    'Remove-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue | Out-Null',
    'exit 0',
  ].join('\n')
}

function normalizeList(value: string | string[] | null | undefined): string[] {
  if (!value) return []
  return (Array.isArray(value) ? value : [value]).map(item => String(item).trim()).filter(Boolean)
}

function isRestrictedLanRule(rule: FirewallRuleRecord, expectedPort?: number): boolean {
  const enabled = String(rule.enabled ?? '').toLowerCase()
  const action = String(rule.action ?? '').toLowerCase()
  const direction = String(rule.direction ?? '').toLowerCase()
  const protocol = String(rule.protocol ?? '').toLowerCase()
  if (enabled !== 'true' && enabled !== '1') return false
  if (action !== 'allow') return false
  if (direction !== 'inbound') return false
  if (protocol !== 'tcp') return false

  const ports = normalizeList(rule.localPort)
  if (ports.length === 0 || ports.some(p => p.toLowerCase() === 'any')) return false
  if (expectedPort !== undefined && !ports.includes(String(expectedPort))) return false

  const remotes = normalizeList(rule.remoteAddress)
  if (remotes.length === 0 || remotes.some(addr => addr.toLowerCase() === 'any' || addr === '0.0.0.0/0')) return false
  return true
}

/**
 * Read-only query for the named Windows Defender Firewall rule via UTF-8 PowerShell
 * (`Get-NetFirewallRule`), avoiding GBK codepage corruption from `netsh.exe`. Requires NO elevation.
 */
export async function getCastFirewallStatus(
  options: { platform?: NodeJS.Platform; execPath?: string; port?: number; run?: FirewallRunner } = {},
): Promise<CastFirewallStatus> {
  const platform = options.platform ?? process.platform
  if (platform !== 'win32') {
    return { supported: false, ruleExists: false, programMatches: false }
  }
  const execPath = options.execPath ?? process.execPath
  const run = options.run ?? defaultRun
  const ps = powershellBinary()
  const encodedQuery = encodePowerShellUtf16(buildStatusQueryScript())
  const res = await run(ps, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodedQuery], 8_000)
  if (res.code !== 0) {
    return { supported: true, ruleExists: false, programMatches: false }
  }
  const trimmed = res.stdout.trim()
  if (!trimmed) {
    return { supported: true, ruleExists: false, programMatches: false }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return { supported: true, ruleExists: false, programMatches: false }
  }
  const rules: FirewallRuleRecord[] = Array.isArray(parsed)
    ? parsed.filter((item): item is FirewallRuleRecord => Boolean(item && typeof item === 'object'))
    : parsed && typeof parsed === 'object'
      ? [parsed as FirewallRuleRecord]
      : []
  if (rules.length === 0) {
    return { supported: true, ruleExists: false, programMatches: false }
  }
  const normalizedTarget = path.win32.resolve(execPath).toLowerCase()
  const programMatches = rules.some(rule => {
    if (!rule.program || typeof rule.program !== 'string') return false
    const normalizedRuleProgram = path.win32.resolve(rule.program).toLowerCase()
    return normalizedRuleProgram === normalizedTarget && isRestrictedLanRule(rule, options.port)
  })
  return { supported: true, ruleExists: true, programMatches }
}

async function runElevatedPowerShell(script: string, run: FirewallRunner): Promise<void> {
  const innerEncoded = encodePowerShellUtf16(script)
  const ps = powershellBinary()
  // Trigger a single Windows UAC consent prompt for the exact encoded UTF-16LE script,
  // forcing UTF-8 stdout/stderr and mapping Win32 ERROR_CANCELLED (1223) cleanly.
  const launcher = [
    ...utf8Prelude(),
    '$ErrorActionPreference = "Stop"',
    'try {',
    `  $p = Start-Process -FilePath ${psSingleQuote(ps)} -ArgumentList @('-NoProfile','-NonInteractive','-WindowStyle','Hidden','-EncodedCommand',${psSingleQuote(innerEncoded)}) -Verb RunAs -WindowStyle Hidden -PassThru -Wait`,
    '  exit $p.ExitCode',
    '} catch {',
    '  $win32 = 0',
    '  if ($_.Exception -and $_.Exception.InnerException -and $_.Exception.InnerException.NativeErrorCode) { $win32 = [int]$_.Exception.InnerException.NativeErrorCode }',
    '  elseif ($_.Exception -and $_.Exception.NativeErrorCode) { $win32 = [int]$_.Exception.NativeErrorCode }',
    '  if ($win32 -eq 1223) { [Console]::Error.WriteLine("UAC_CANCELLED:1223"); exit 1223 }',
    '  [Console]::Error.WriteLine($_.Exception.Message)',
    '  exit 1',
    '}',
  ].join('\n')
  const encodedLauncher = encodePowerShellUtf16(launcher)
  const res = await run(ps, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodedLauncher], 60_000)
  if (res.code !== 0) {
    const detail = (res.stderr || res.stdout).trim()
    if (res.code === 1223 || /UAC_CANCELLED|canceled|cancelled|取消|1223/i.test(detail)) {
      throw new Error('已取消管理员权限授权，未修改防火墙规则')
    }
    throw new Error('防火墙规则配置失败，请确认已允许管理员权限弹窗')
  }
}

/**
 * Trigger a single UAC prompt to create/update the named inbound allow rule for
 * `process.execPath` strictly limited to TCP, cast port(s), and LAN subnets.
 */
export async function allowCastFirewall(
  options: { platform?: NodeJS.Platform; execPath?: string; port?: number; run?: FirewallRunner } = {},
): Promise<CastFirewallStatus> {
  const platform = options.platform ?? process.platform
  if (platform !== 'win32') {
    return { supported: false, ruleExists: false, programMatches: false }
  }
  const execPath = options.execPath ?? process.execPath
  const run = options.run ?? defaultRun
  const script = buildElevatedAllowScript(execPath, { port: options.port })
  await runElevatedPowerShell(script, run)
  return await getCastFirewallStatus({ platform, execPath, port: options.port, run })
}

/**
 * Trigger a single UAC prompt to remove the named `Fy1Sync LAN Cast` firewall rule.
 */
export async function removeCastFirewall(
  options: { platform?: NodeJS.Platform; execPath?: string; run?: FirewallRunner } = {},
): Promise<CastFirewallStatus> {
  const platform = options.platform ?? process.platform
  if (platform !== 'win32') {
    return { supported: false, ruleExists: false, programMatches: false }
  }
  const execPath = options.execPath ?? process.execPath
  const run = options.run ?? defaultRun
  const script = buildElevatedRemoveScript()
  await runElevatedPowerShell(script, run)
  return await getCastFirewallStatus({ platform, execPath, run })
}
