import { describe, expect, it, vi } from 'vitest'
import {
  allowCastFirewall,
  buildElevatedAllowScript,
  buildElevatedRemoveScript,
  buildStatusQueryScript,
  CAST_FIREWALL_REMOTE_SUBNETS,
  CAST_FIREWALL_RULE_NAME,
  DEFAULT_CAST_FIREWALL_PORT_RANGE,
  encodePowerShellUtf16,
  getCastFirewallStatus,
  removeCastFirewall,
} from './windowsFirewall'

function decodeEncodedCommand(args: string[]): string {
  const idx = args.indexOf('-EncodedCommand')
  if (idx < 0 || !args[idx + 1]) return ''
  return Buffer.from(args[idx + 1]!, 'base64').toString('utf16le')
}

describe('windowsFirewall', () => {
  it('returns unsupported on non-Windows platforms without running commands', async () => {
    const run = vi.fn()
    expect(await getCastFirewallStatus({ platform: 'darwin', run })).toEqual({
      supported: false,
      ruleExists: false,
      programMatches: false,
    })
    expect(await allowCastFirewall({ platform: 'linux', run })).toEqual({
      supported: false,
      ruleExists: false,
      programMatches: false,
    })
    expect(run).not.toHaveBeenCalled()
  })

  it('builds UTF-8 restricted LAN TCP PowerShell scripts, supports single-quote & Chinese paths, and rejects unsafe paths', () => {
    const allowScript = buildElevatedAllowScript("C:\\Users\\O'Connor\\应用\\Fy1Sync.exe", { port: 54321 })
    expect(allowScript).toContain('[Console]::OutputEncoding = [System.Text.Encoding]::UTF8')
    expect(allowScript).toContain(`'${CAST_FIREWALL_RULE_NAME}'`)
    expect(allowScript).toContain("C:\\Users\\O''Connor\\应用\\Fy1Sync.exe")
    expect(allowScript).toContain('-Protocol TCP')
    expect(allowScript).toContain("-LocalPort $localPort")
    expect(allowScript).toContain("'54321'")
    for (const subnet of CAST_FIREWALL_REMOTE_SUBNETS) {
      expect(allowScript).toContain(`'${subnet}'`)
    }
    expect(Buffer.from(encodePowerShellUtf16(allowScript), 'base64').toString('utf16le')).toBe(allowScript)

    const defaultPortScript = buildElevatedAllowScript('C:\\Apps\\Fy1Sync\\Fy1Sync.exe')
    expect(defaultPortScript).toContain(`'${DEFAULT_CAST_FIREWALL_PORT_RANGE}'`)

    const removeScript = buildElevatedRemoveScript()
    expect(removeScript).toContain('Remove-NetFirewallRule')
    expect(removeScript).toContain(CAST_FIREWALL_RULE_NAME)

    const queryScript = buildStatusQueryScript()
    expect(queryScript).toContain('[Console]::OutputEncoding = [System.Text.Encoding]::UTF8')
    expect(queryScript).toContain('Get-NetFirewallRule')

    expect(() => buildElevatedAllowScript('C:\\Apps\\bad"quote.exe')).toThrow()
    expect(() => buildElevatedAllowScript('C:\\Apps\\script.bat')).toThrow()
    expect(() => buildElevatedAllowScript('C:\\Apps\\Fy1Sync.exe', { port: 0 })).toThrow()
    expect(() => buildElevatedAllowScript('C:\\Apps\\Fy1Sync.exe', { port: 70000 })).toThrow()
  })

  it('queries UTF-8 JSON rule status, matches Chinese & single-quote paths, and flags wide-open legacy rules for update', async () => {
    const targetExe = "C:\\Users\\张三\\O'Connor\\Fy1Sync.exe"
    const run = vi.fn(async (file: string, args: string[]) => {
      expect(file.toLowerCase()).toContain('powershell.exe')
      const decoded = decodeEncodedCommand(args)
      expect(decoded).toContain('[Console]::OutputEncoding = [System.Text.Encoding]::UTF8')
      return {
        code: 0,
        stdout: JSON.stringify([{
          program: targetExe.toLowerCase(),
          protocol: 'TCP',
          localPort: DEFAULT_CAST_FIREWALL_PORT_RANGE,
          remoteAddress: [...CAST_FIREWALL_REMOTE_SUBNETS],
          enabled: 'True',
          action: 'Allow',
          direction: 'Inbound',
        }]),
        stderr: '',
      }
    })
    const status = await getCastFirewallStatus({
      platform: 'win32',
      execPath: targetExe,
      run,
    })
    expect(status).toEqual({ supported: true, ruleExists: true, programMatches: true })

    // Legacy wide-open rule (Any remote address / Any protocol) must be flagged as needing update
    const legacyRun = vi.fn(async () => ({
      code: 0,
      stdout: JSON.stringify([{
        program: targetExe,
        protocol: 'Any',
        localPort: 'Any',
        remoteAddress: ['Any'],
        enabled: 'True',
        action: 'Allow',
        direction: 'Inbound',
      }]),
      stderr: '',
    }))
    const legacyStatus = await getCastFirewallStatus({
      platform: 'win32',
      execPath: targetExe,
      run: legacyRun,
    })
    expect(legacyStatus).toEqual({ supported: true, ruleExists: true, programMatches: false })
  })

  it('runs elevated allow/remove via UTF-16LE -EncodedCommand RunAs, detects UAC 1223 cancel cleanly, and re-queries status', async () => {
    let exists = false
    const exe = 'C:\\Apps\\Fy1Sync\\Fy1Sync.exe'
    const run = vi.fn(async (file: string, args: string[]) => {
      expect(file.toLowerCase()).toContain('powershell.exe')
      const decoded = decodeEncodedCommand(args)
      if (decoded.includes('-Verb RunAs')) {
        exists = !exists
        return { code: 0, stdout: '', stderr: '' }
      }
      return {
        code: 0,
        stdout: exists
          ? JSON.stringify([{
            program: exe,
            protocol: 'TCP',
            localPort: DEFAULT_CAST_FIREWALL_PORT_RANGE,
            remoteAddress: [...CAST_FIREWALL_REMOTE_SUBNETS],
            enabled: 'True',
            action: 'Allow',
            direction: 'Inbound',
          }])
          : '[]',
        stderr: '',
      }
    })

    const added = await allowCastFirewall({ platform: 'win32', execPath: exe, run })
    expect(added).toEqual({ supported: true, ruleExists: true, programMatches: true })

    const removed = await removeCastFirewall({ platform: 'win32', execPath: exe, run })
    expect(removed).toEqual({ supported: true, ruleExists: false, programMatches: false })

    // UAC cancellation returns Win32 1223 cleanly regardless of system locale
    const cancelRun = vi.fn(async () => ({
      code: 1223,
      stdout: '',
      stderr: 'UAC_CANCELLED:1223',
    }))
    await expect(allowCastFirewall({ platform: 'win32', execPath: exe, run: cancelRun }))
      .rejects.toThrow('已取消管理员权限授权，未修改防火墙规则')
  })
})
