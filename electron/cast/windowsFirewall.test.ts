import { describe, expect, it, vi } from 'vitest'
import {
  allowCastFirewall,
  buildElevatedAllowScript,
  buildElevatedRemoveScript,
  CAST_FIREWALL_RULE_NAME,
  encodePowerShellUtf16,
  getCastFirewallStatus,
  removeCastFirewall,
} from './windowsFirewall'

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

  it('builds safe encoded PowerShell scripts and rejects invalid executable paths', () => {
    const allowScript = buildElevatedAllowScript('C:\\Apps\\Fy1Sync\\Fy1Sync.exe')
    expect(allowScript).toContain(`name="${CAST_FIREWALL_RULE_NAME}"`)
    expect(allowScript).toContain('profile=private,public')
    expect(allowScript).toContain('C:\\Apps\\Fy1Sync\\Fy1Sync.exe')
    expect(Buffer.from(encodePowerShellUtf16(allowScript), 'base64').toString('utf16le')).toBe(allowScript)

    const removeScript = buildElevatedRemoveScript()
    expect(removeScript).toContain(`delete rule name="${CAST_FIREWALL_RULE_NAME}"`)

    expect(() => buildElevatedAllowScript('C:\\Apps\\bad"quote.exe')).toThrow()
    expect(() => buildElevatedAllowScript('C:\\Apps\\script.bat')).toThrow()
  })

  it('queries rule presence and matches executable path case-insensitively without elevation', async () => {
    const run = vi.fn(async () => ({
      code: 0,
      stdout: 'Rule Name: Fy1Sync LAN Cast\nProgram: c:\\apps\\fy1sync\\fy1sync.exe\n',
      stderr: '',
    }))
    const status = await getCastFirewallStatus({
      platform: 'win32',
      execPath: 'C:\\Apps\\Fy1Sync\\Fy1Sync.exe',
      run,
    })
    expect(status).toEqual({ supported: true, ruleExists: true, programMatches: true })
  })

  it('runs elevated allow/remove via Start-Process -Verb RunAs and re-queries status', async () => {
    let exists = false
    const run = vi.fn(async (file: string, args: string[]) => {
      if (file.toLowerCase().endsWith('powershell.exe')) {
        const cmd = args.at(-1) ?? ''
        expect(cmd).toContain('-Verb RunAs')
        exists = !exists
        return { code: 0, stdout: '', stderr: '' }
      }
      return exists
        ? { code: 0, stdout: 'Program: C:\\Apps\\Fy1Sync\\Fy1Sync.exe', stderr: '' }
        : { code: 1, stdout: '', stderr: 'No rules match' }
    })

    const added = await allowCastFirewall({ platform: 'win32', execPath: 'C:\\Apps\\Fy1Sync\\Fy1Sync.exe', run })
    expect(added).toEqual({ supported: true, ruleExists: true, programMatches: true })

    const removed = await removeCastFirewall({ platform: 'win32', execPath: 'C:\\Apps\\Fy1Sync\\Fy1Sync.exe', run })
    expect(removed).toEqual({ supported: true, ruleExists: false, programMatches: false })
  })
})
