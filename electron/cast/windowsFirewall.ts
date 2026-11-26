import { execFile } from 'node:child_process'
import path from 'node:path'

export const CAST_FIREWALL_RULE_NAME = 'Fy1Sync LAN Cast'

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

function defaultRun(file: string, args: string[], timeoutMs: number): Promise<FirewallExecResult> {
  return new Promise(resolve => {
    execFile(file, args, { windowsHide: true, timeout: timeoutMs, maxBuffer: 512 * 1024 }, (error, stdout, stderr) => {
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
  if (!/^[A-Za-z]:\\/.test(normalized) || /[\r\n\0"']/.test(normalized) || !normalized.toLowerCase().endsWith('.exe')) {
    throw new Error('无效的 Windows 程序路径，无法配置防火墙规则')
  }
  return normalized
}

function systemBinary(name: string): string {
  const root = process.env.SystemRoot || 'C:\\Windows'
  return path.win32.join(root, 'System32', name)
}

function powershellBinary(): string {
  const root = process.env.SystemRoot || 'C:\\Windows'
  return path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

export function encodePowerShellUtf16(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64')
}

export function buildElevatedAllowScript(execPath: string): string {
  const safeExe = validateWindowsExecutablePath(execPath)
  const netsh = systemBinary('netsh.exe')
  return [
    `$netsh = '${netsh}'`,
    `$exe = '${safeExe}'`,
    `& $netsh advfirewall firewall delete rule name="${CAST_FIREWALL_RULE_NAME}" | Out-Null`,
    `& $netsh advfirewall firewall add rule name="${CAST_FIREWALL_RULE_NAME}" dir=in action=allow program="$exe" profile=private,public enable=yes description="Allow Fy1Sync LAN Cast"`,
    'exit $LASTEXITCODE',
  ].join('\n')
}

export function buildElevatedRemoveScript(): string {
  const netsh = systemBinary('netsh.exe')
  return [
    `$netsh = '${netsh}'`,
    `& $netsh advfirewall firewall delete rule name="${CAST_FIREWALL_RULE_NAME}" | Out-Null`,
    'exit 0',
  ].join('\n')
}

/**
 * Read-only query for the named Windows Defender Firewall rule. Requires NO elevation.
 */
export async function getCastFirewallStatus(
  options: { platform?: NodeJS.Platform; execPath?: string; run?: FirewallRunner } = {},
): Promise<CastFirewallStatus> {
  const platform = options.platform ?? process.platform
  if (platform !== 'win32') {
    return { supported: false, ruleExists: false, programMatches: false }
  }
  const execPath = options.execPath ?? process.execPath
  const run = options.run ?? defaultRun
  const netsh = systemBinary('netsh.exe')
  const res = await run(netsh, [
    'advfirewall', 'firewall', 'show', 'rule', `name=${CAST_FIREWALL_RULE_NAME}`, 'verbose',
  ], 6_000)
  if (res.code !== 0) {
    return { supported: true, ruleExists: false, programMatches: false }
  }
  const normalizedTarget = path.win32.resolve(execPath).toLowerCase()
  const programMatches = res.stdout.toLowerCase().includes(normalizedTarget)
  return { supported: true, ruleExists: true, programMatches }
}

async function runElevatedPowerShell(script: string, run: FirewallRunner): Promise<void> {
  const innerEncoded = encodePowerShellUtf16(script)
  const ps = powershellBinary()
  // Trigger a single Windows UAC consent prompt for the exact encoded netsh script.
  const launcher = [
    '$ErrorActionPreference = "Stop"',
    `$p = Start-Process -FilePath '${ps}' -ArgumentList @('-NoProfile','-NonInteractive','-WindowStyle','Hidden','-EncodedCommand','${innerEncoded}') -Verb RunAs -WindowStyle Hidden -PassThru -Wait`,
    'exit $p.ExitCode',
  ].join('; ')
  const res = await run(ps, ['-NoProfile', '-NonInteractive', '-Command', launcher], 60_000)
  if (res.code !== 0) {
    const detail = (res.stderr || res.stdout).trim()
    if (/canceled|cancelled|取消|1223/i.test(detail)) {
      throw new Error('已取消管理员权限授权，未修改防火墙规则')
    }
    throw new Error('防火墙规则配置失败，请确认已允许管理员权限弹窗')
  }
}

/**
 * Trigger a single UAC prompt to create/update the named inbound allow rule for
 * `process.execPath` across both Private and Public Windows network profiles.
 */
export async function allowCastFirewall(
  options: { platform?: NodeJS.Platform; execPath?: string; run?: FirewallRunner } = {},
): Promise<CastFirewallStatus> {
  const platform = options.platform ?? process.platform
  if (platform !== 'win32') {
    return { supported: false, ruleExists: false, programMatches: false }
  }
  const execPath = options.execPath ?? process.execPath
  const run = options.run ?? defaultRun
  const script = buildElevatedAllowScript(execPath)
  await runElevatedPowerShell(script, run)
  return await getCastFirewallStatus({ platform, execPath, run })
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
