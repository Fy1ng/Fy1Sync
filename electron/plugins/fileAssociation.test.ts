import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  ensureWindowsFyFileAssociation,
  extractPluginPackagePathFromArgv,
  extractPluginPackagePathsFromArgv,
  normalizePluginPackageInput,
  probeWindowsFyRegistryState,
  resolveWindowsFyIconLocation,
  stripPluginPackageArgs,
  WINDOWS_FY_CMD_KEY,
  WINDOWS_FY_EXT_KEY,
  WINDOWS_FY_ICON_KEY,
  WINDOWS_FY_ICON_RELATIVE_PATH,
  WINDOWS_FY_OPEN_KEY,
  WINDOWS_FY_OPEN_WITH_KEY,
  WINDOWS_FY_PROG_ID,
  WINDOWS_FY_PROG_KEY,
  WINDOWS_FY_SHELL_KEY,
  WINDOWS_QUERY_FY_ASSOC_PS_COMMAND,
  WINDOWS_SHELL_NOTIFY_PS_COMMAND,
  type ExecFileAsync,
  type FyAssociationRegistryProbe,
} from './fileAssociation'
import { buildSafeRestartArgs } from '../startupGuard'

const emptyProbe = (): FyAssociationRegistryProbe => ({
  hkcu: { status: 'missing' },
  hkcuCmd: { status: 'missing' },
  hkcuIcon: { status: 'missing' },
  hklm: { status: 'missing' },
})

describe('extractPluginPackagePathsFromArgv, normalizePluginPackageInput & stripPluginPackageArgs', () => {
  it('extracts multiple .fy paths in FIFO order, respects cwd, and decodes file:// URIs', () => {
    expect(extractPluginPackagePathFromArgv(['C:\\Apps\\Fy1Sync.exe', 'C:\\Users\\demo\\douyu-ex.fy'], { packaged: true }))
      .toBe(path.resolve('C:\\Users\\demo\\douyu-ex.fy'))
    expect(extractPluginPackagePathsFromArgv([
      'C:\\Apps\\Fy1Sync.exe',
      'a.fy',
      'b.fy',
      'A.FY',
    ], { packaged: true, cwd: 'D:\\Queue', platform: 'win32' })).toEqual([
      'D:\\Queue\\a.fy',
      'D:\\Queue\\b.fy',
    ])
    expect(extractPluginPackagePathFromArgv(['electron.exe', '.', '--safe-mode', 'C:\\Users\\demo\\plugin.FY'], { packaged: false }))
      .toBe(path.resolve('C:\\Users\\demo\\plugin.FY'))
    expect(extractPluginPackagePathFromArgv(['Fy1Sync.exe', '--user-data-dir', 'C:\\temp\\weird.fy', 'C:\\real\\ok.fy'], { packaged: true }))
      .toBe(path.resolve('C:\\real\\ok.fy'))
    expect(extractPluginPackagePathFromArgv(['Fy1Sync.exe', '--', 'C:\\pos\\sample.fy'], { packaged: true }))
      .toBe(path.resolve('C:\\pos\\sample.fy'))
    expect(extractPluginPackagePathFromArgv(['/usr/bin/fy1sync', 'file:///home/demo/my%20plugin.fy'], { packaged: true, platform: 'linux' }))
      .toBe('/home/demo/my plugin.fy')
    expect(normalizePluginPackageInput('file:///C:/Users/demo/my%20plugin.fy', { platform: 'win32' }))
      .toBe('C:\\Users\\demo\\my plugin.fy')

    expect(extractPluginPackagePathFromArgv(['Fy1Sync.exe', '--safe-mode'], { packaged: true })).toBeNull()
    expect(extractPluginPackagePathFromArgv(['Fy1Sync.exe', 'C:\\Users\\demo\\archive.zip'], { packaged: true })).toBeNull()
    expect(extractPluginPackagePathFromArgv(['Fy1Sync.exe', '.fy'], { packaged: true })).toBeNull()
    expect(normalizePluginPackageInput('C:\\Users\\demo\\archive.zip', { platform: 'win32' })).toBeNull()
    expect(normalizePluginPackageInput('C:\\Users\\demo\\archive.zip', { platform: 'win32', allowZip: true }))
      .toBe('C:\\Users\\demo\\archive.zip')
    expect(normalizePluginPackageInput('.zip', { platform: 'win32', allowZip: true })).toBeNull()
  })

  it('strips positional .fy paths/URIs without disturbing switch values or --flag=value.fy args', () => {
    expect(stripPluginPackageArgs([
      '.',
      '--disable-gpu',
      '--log-file',
      'D:\\logs\\session.fy',
      '--user-data-dir=D:\\profile.fy',
      'C:\\demo\\douyu-ex.fy',
      '--safe-mode',
    ])).toEqual([
      '.',
      '--disable-gpu',
      '--log-file',
      'D:\\logs\\session.fy',
      '--user-data-dir=D:\\profile.fy',
      '--safe-mode',
    ])
    expect(stripPluginPackageArgs(['--safe-mode', '--', 'C:\\demo\\douyu-ex.fy'])).toEqual(['--safe-mode'])
    expect(stripPluginPackageArgs(['file:///home/demo/a.fy'], { platform: 'linux' })).toEqual([])
    expect(buildSafeRestartArgs([
      'Fy1Sync.exe',
      '--no-sandbox',
      '--user-data-dir=D:\\profile.fy',
      '--log-file',
      'D:\\logs\\boot.fy',
      'C:\\Downloads\\douyu-ex.fy',
    ])).toEqual([
      '--user-data-dir=D:\\profile.fy',
      '--log-file',
      'D:\\logs\\boot.fy',
    ])
  })
})

describe('ensureWindowsFyFileAssociation', () => {
  it('skips non-windows, unpackaged dev, test/isolated profiles, and invalid executable paths', async () => {
    const exec = vi.fn<ExecFileAsync>()
    expect(await ensureWindowsFyFileAssociation({
      platform: 'darwin', isPackaged: true, isTestMode: false, isIsolatedUserData: false, execPath: 'C:\\Apps\\Fy1Sync.exe', exec,
    })).toEqual({ status: 'skipped-platform' })
    expect(await ensureWindowsFyFileAssociation({
      platform: 'win32', isPackaged: false, isTestMode: false, isIsolatedUserData: false, execPath: 'C:\\Apps\\Fy1Sync.exe', exec,
    })).toEqual({ status: 'skipped-unpackaged' })
    expect(await ensureWindowsFyFileAssociation({
      platform: 'win32', isPackaged: true, isTestMode: true, isIsolatedUserData: false, execPath: 'C:\\Apps\\Fy1Sync.exe', exec,
    })).toEqual({ status: 'skipped-test-or-isolated' })
    expect(await ensureWindowsFyFileAssociation({
      platform: 'win32', isPackaged: true, isTestMode: false, isIsolatedUserData: true, execPath: 'C:\\Apps\\Fy1Sync.exe', exec,
    })).toEqual({ status: 'skipped-test-or-isolated' })
    expect(await ensureWindowsFyFileAssociation({
      platform: 'win32', isPackaged: true, isTestMode: false, isIsolatedUserData: false, execPath: 'C:\\Apps\\missing.exe',
      existsSync: () => false, exec,
    })).toEqual({ status: 'skipped-invalid-exec' })
    expect(exec).not.toHaveBeenCalled()
  })

  it('respects existing third-party HKCU, HKLM, and fy_auto_file handlers and fails closed on query errors', async () => {
    const execNeverWrite = vi.fn<ExecFileAsync>(async () => { throw new Error('unexpected write') })

    expect(await ensureWindowsFyFileAssociation({
      platform: 'win32', isPackaged: true, isTestMode: false, isIsolatedUserData: false,
      execPath: 'C:\\Apps\\Fy1Sync\\Fy1Sync.exe', existsSync: () => true, exec: execNeverWrite,
      probeRegistry: async () => ({ ...emptyProbe(), hkcu: { status: 'found', value: 'OtherApp.File' } }),
    })).toEqual({ status: 'skipped-other-handler', currentProgId: 'OtherApp.File' })

    expect(await ensureWindowsFyFileAssociation({
      platform: 'win32', isPackaged: true, isTestMode: false, isIsolatedUserData: false,
      execPath: 'C:\\Apps\\Fy1Sync\\Fy1Sync.exe', existsSync: () => true, exec: execNeverWrite,
      probeRegistry: async () => ({ ...emptyProbe(), hkcu: { status: 'found', value: 'fy_auto_file' } }),
    })).toEqual({ status: 'skipped-other-handler', currentProgId: 'fy_auto_file' })

    expect(await ensureWindowsFyFileAssociation({
      platform: 'win32', isPackaged: true, isTestMode: false, isIsolatedUserData: false,
      execPath: 'C:\\Apps\\Fy1Sync\\Fy1Sync.exe', existsSync: () => true, exec: execNeverWrite,
      probeRegistry: async () => ({ ...emptyProbe(), hklm: { status: 'found', value: 'ThirdParty.FyDoc' } }),
    })).toEqual({ status: 'skipped-other-handler', currentProgId: 'ThirdParty.FyDoc' })

    const failRes = await ensureWindowsFyFileAssociation({
      platform: 'win32', isPackaged: true, isTestMode: false, isIsolatedUserData: false,
      execPath: 'C:\\Apps\\Fy1Sync\\Fy1Sync.exe', existsSync: () => true, exec: execNeverWrite,
      probeRegistry: async () => ({ ...emptyProbe(), hkcu: { status: 'error', error: 'Access denied' } }),
    })
    expect(failRes).toEqual({ status: 'failed', error: 'Access denied' })
    expect(execNeverWrite).not.toHaveBeenCalled()
  })

  it('returns already-registered with zero writes when Fy1Sync.fy command and dedicated icon already match', async () => {
    const execPath = path.win32.resolve('C:\\Program Files\\Fy1Sync\\Fy1Sync.exe')
    const dedicatedIcon = path.win32.join(path.win32.dirname(execPath), WINDOWS_FY_ICON_RELATIVE_PATH)
    expect(resolveWindowsFyIconLocation(execPath, target => target === dedicatedIcon)).toBe(`"${dedicatedIcon}",0`)
    expect(resolveWindowsFyIconLocation(execPath, () => false)).toBe(`"${execPath}",0`)

    const exec = vi.fn<ExecFileAsync>(async () => { throw new Error('unexpected write') })
    const notifyShell = vi.fn(async () => {})
    const res = await ensureWindowsFyFileAssociation({
      platform: 'win32', isPackaged: true, isTestMode: false, isIsolatedUserData: false,
      execPath, existsSync: () => true, exec, notifyShell,
      probeRegistry: async () => ({
        hkcu: { status: 'found', value: WINDOWS_FY_PROG_ID },
        hkcuCmd: { status: 'found', value: `"${execPath}" "%1"` },
        hkcuIcon: { status: 'found', value: `"${dedicatedIcon}",0` },
        hklm: { status: 'missing' },
      }),
    })
    expect(res).toEqual({ status: 'already-registered', progId: WINDOWS_FY_PROG_ID })
    expect(notifyShell).not.toHaveBeenCalled()
    expect(exec).not.toHaveBeenCalled()
  })

  it('updates DefaultIcon and notifies shell when upgrading from legacy Fy1Sync.exe icon to dedicated fy-plugin.ico', async () => {
    const execPath = path.win32.resolve('C:\\Apps\\Fy1Sync\\Fy1Sync.exe')
    const dedicatedIcon = path.win32.join(path.win32.dirname(execPath), WINDOWS_FY_ICON_RELATIVE_PATH)
    const writes: Array<readonly string[]> = []
    const exec = vi.fn<ExecFileAsync>(async (_file, args) => {
      writes.push(args)
      return { stdout: '', stderr: '' }
    })
    const notifyShell = vi.fn(async () => {})

    const res = await ensureWindowsFyFileAssociation({
      platform: 'win32', isPackaged: true, isTestMode: false, isIsolatedUserData: false,
      execPath, existsSync: () => true, exec, notifyShell,
      probeRegistry: async () => ({
        hkcu: { status: 'found', value: WINDOWS_FY_PROG_ID },
        hkcuCmd: { status: 'found', value: `"${execPath}" "%1"` },
        hkcuIcon: { status: 'found', value: `"${execPath}",0` },
        hklm: { status: 'missing' },
      }),
    })
    expect(res).toEqual({ status: 'registered', progId: WINDOWS_FY_PROG_ID })
    expect(notifyShell).toHaveBeenCalledTimes(1)
    expect(writes[4]).toContain(`"${dedicatedIcon}",0`)

    // Fails closed when probing DefaultIcon errors
    const errRes = await ensureWindowsFyFileAssociation({
      platform: 'win32', isPackaged: true, isTestMode: false, isIsolatedUserData: false,
      execPath, existsSync: () => true, exec: vi.fn<ExecFileAsync>(async () => { throw new Error('unexpected write') }),
      probeRegistry: async () => ({
        hkcu: { status: 'found', value: WINDOWS_FY_PROG_ID },
        hkcuCmd: { status: 'found', value: `"${execPath}" "%1"` },
        hkcuIcon: { status: 'error', error: 'Icon key denied' },
        hklm: { status: 'missing' },
      }),
    })
    expect(errRes).toEqual({ status: 'failed', error: 'Icon key denied' })
  })

  it('writes HKCU current-user .fy keys with dedicated icon (or exe fallback) and notifies shell when unowned', async () => {
    const execPath = path.win32.resolve('D:\\Portable Apps\\Fy1Sync\\Fy1Sync.exe')
    const dedicatedIcon = path.win32.join(path.win32.dirname(execPath), WINDOWS_FY_ICON_RELATIVE_PATH)
    const writes: Array<readonly string[]> = []
    const exec = vi.fn<ExecFileAsync>(async (_file, args) => {
      writes.push(args)
      return { stdout: '', stderr: '' }
    })
    const notifyShell = vi.fn(async () => {})
    const res = await ensureWindowsFyFileAssociation({
      platform: 'win32', isPackaged: true, isTestMode: false, isIsolatedUserData: false,
      execPath, existsSync: () => true, exec, notifyShell,
      probeRegistry: async () => emptyProbe(),
    })
    expect(res).toEqual({ status: 'registered', progId: WINDOWS_FY_PROG_ID })
    expect(notifyShell).toHaveBeenCalledTimes(1)
    expect(writes.map(a => a[1])).toEqual([
      WINDOWS_FY_EXT_KEY,
      WINDOWS_FY_EXT_KEY,
      WINDOWS_FY_OPEN_WITH_KEY,
      WINDOWS_FY_PROG_KEY,
      WINDOWS_FY_ICON_KEY,
      WINDOWS_FY_SHELL_KEY,
      WINDOWS_FY_OPEN_KEY,
      WINDOWS_FY_CMD_KEY,
    ])
    expect(writes[4]).toContain(`"${dedicatedIcon}",0`)
    expect(writes[7]).toContain(`"${execPath}" "%1"`)

    // Falls back to executable icon when fy-plugin.ico is absent
    const fallbackWrites: Array<readonly string[]> = []
    const fallbackRes = await ensureWindowsFyFileAssociation({
      platform: 'win32', isPackaged: true, isTestMode: false, isIsolatedUserData: false,
      execPath, existsSync: target => target === execPath,
      exec: vi.fn<ExecFileAsync>(async (_file, args) => {
        fallbackWrites.push(args)
        return { stdout: '', stderr: '' }
      }),
      notifyShell: vi.fn(async () => {}),
      probeRegistry: async () => emptyProbe(),
    })
    expect(fallbackRes).toEqual({ status: 'registered', progId: WINDOWS_FY_PROG_ID })
    expect(fallbackWrites[4]).toContain(`"${execPath}",0`)
  })

  it('executes real read-only structured .NET registry probe and validates PowerShell syntax on Windows', async () => {
    if (process.platform !== 'win32') return
    // 1. Validate both PowerShell scripts parse with zero syntax errors.
    for (const cmd of [WINDOWS_QUERY_FY_ASSOC_PS_COMMAND, WINDOWS_SHELL_NOTIFY_PS_COMMAND]) {
      const check = spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          '$errs = $null; [void][System.Management.Automation.Language.Parser]::ParseInput($env:FY1_PS_CMD, [ref]$null, [ref]$errs); if ($errs.Count -gt 0) { Write-Error ($errs | Out-String); exit 1 }',
        ],
        { encoding: 'utf8', windowsHide: true, env: { ...process.env, FY1_PS_CMD: cmd } },
      )
      expect(check.status, check.stderr).toBe(0)
    }

    // 2. Run real read-only probe on this host (works on Chinese/non-UTF-8 Windows without mojibake!).
    const liveProbe = await probeWindowsFyRegistryState()
    expect(['missing', 'found']).toContain(liveProbe.hkcu.status)
    expect(['missing', 'found']).toContain(liveProbe.hkcuCmd.status)
    expect(['missing', 'found']).toContain(liveProbe.hkcuIcon.status)
    expect(['missing', 'found']).toContain(liveProbe.hklm.status)
  })
})
