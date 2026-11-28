import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { spawn as spawnPowerShell, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { browserCloser, normalizeWindowsPath, resolveBrowserProcessTarget } from './browserCloser'
import { BrowserImportError } from './browserImportError'
import type { DiscoveredBrowserProfile } from './browserProfiles'

function mockSpawn(handler: (stdin: string, child: EventEmitter & { kill: ReturnType<typeof vi.fn>; stdout: PassThrough; stderr: PassThrough; stdin: PassThrough }) => void) {
  return vi.fn(() => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: vi.fn(),
    })
    let input = ''
    child.stdin.on('data', chunk => { input += chunk.toString('utf8') })
    child.stdin.on('end', () => handler(input, child))
    return child as unknown as ChildProcess
  })
}

const edgeProfile: DiscoveredBrowserProfile = {
  id: 'e'.repeat(32),
  browser: 'edge',
  browserName: 'Microsoft Edge',
  name: '个人',
  isDefault: true,
  directory: 'C:\\Users\\Alice\\AppData\\Local\\Microsoft\\Edge\\User Data\\Default',
  database: 'C:\\Users\\Alice\\AppData\\Local\\Microsoft\\Edge\\User Data\\Default\\Network\\Cookies',
  localState: 'C:\\Users\\Alice\\AppData\\Local\\Microsoft\\Edge\\User Data\\Local State',
}

describe('browser process target resolution', () => {
  it('maps Chromium channels and Firefox to isolated process targets', () => {
    expect(resolveBrowserProcessTarget(edgeProfile)).toEqual({
      imageName: 'msedge.exe',
      excludedPathFragments: ['\\microsoft\\edge beta\\', '\\microsoft\\edge dev\\', '\\microsoft\\edge sxs\\'],
      expectedUserDataDir: 'c:\\users\\alice\\appdata\\local\\microsoft\\edge\\user data',
    })
    expect(resolveBrowserProcessTarget({
      browser: 'edge',
      browserName: 'Microsoft Edge Beta',
      directory: 'C:\\Users\\Alice\\AppData\\Local\\Microsoft\\Edge Beta\\User Data\\Profile 1',
    })).toEqual({
      imageName: 'msedge.exe',
      requiredPathFragment: '\\microsoft\\edge beta\\',
      expectedUserDataDir: 'c:\\users\\alice\\appdata\\local\\microsoft\\edge beta\\user data',
    })
    expect(resolveBrowserProcessTarget({
      browser: 'edge',
      browserName: 'Microsoft Edge Canary',
      directory: 'C:\\Users\\Alice\\AppData\\Local\\Microsoft\\Edge SxS\\User Data\\Default',
    })).toEqual({
      imageName: 'msedge.exe',
      requiredPathFragment: '\\microsoft\\edge sxs\\',
      expectedUserDataDir: 'c:\\users\\alice\\appdata\\local\\microsoft\\edge sxs\\user data',
    })
    expect(resolveBrowserProcessTarget({
      browser: 'chrome',
      browserName: 'Google Chrome',
      directory: 'C:\\Users\\Alice\\AppData\\Local\\Google\\Chrome\\User Data\\Default',
    })).toEqual({
      imageName: 'chrome.exe',
      excludedPathFragments: ['\\google\\chrome beta\\', '\\google\\chrome dev\\', '\\google\\chrome sxs\\'],
      chromeProduct: 'chrome',
      expectedUserDataDir: 'c:\\users\\alice\\appdata\\local\\google\\chrome\\user data',
    })
    expect(resolveBrowserProcessTarget({
      browser: 'chrome',
      browserName: 'Google Chrome Canary',
      directory: 'C:\\Users\\Alice\\AppData\\Local\\Google\\Chrome SxS\\User Data\\Default',
    })).toEqual({
      imageName: 'chrome.exe',
      requiredPathFragment: '\\google\\chrome sxs\\',
      chromeProduct: 'chrome',
      expectedUserDataDir: 'c:\\users\\alice\\appdata\\local\\google\\chrome sxs\\user data',
    })
    expect(resolveBrowserProcessTarget({
      browser: 'brave',
      browserName: 'Brave',
      directory: 'C:\\Users\\Alice\\AppData\\Local\\BraveSoftware\\Brave-Browser\\User Data\\Default',
    })).toEqual({
      imageName: 'brave.exe',
      excludedPathFragments: ['\\bravesoftware\\brave-browser-beta\\', '\\bravesoftware\\brave-browser-nightly\\'],
      expectedUserDataDir: 'c:\\users\\alice\\appdata\\local\\bravesoftware\\brave-browser\\user data',
    })
    expect(resolveBrowserProcessTarget({
      browser: 'brave',
      browserName: 'Brave Beta',
      directory: 'C:\\Users\\Alice\\AppData\\Local\\BraveSoftware\\Brave-Browser-Beta\\User Data\\Default',
    })).toEqual({
      imageName: 'brave.exe',
      requiredPathFragment: '\\bravesoftware\\brave-browser-beta\\',
      expectedUserDataDir: 'c:\\users\\alice\\appdata\\local\\bravesoftware\\brave-browser-beta\\user data',
    })
    expect(resolveBrowserProcessTarget({
      browser: 'brave',
      browserName: 'Brave Nightly',
      directory: 'C:\\Users\\Alice\\AppData\\Local\\BraveSoftware\\Brave-Browser-Nightly\\User Data\\Default',
    })).toEqual({
      imageName: 'brave.exe',
      requiredPathFragment: '\\bravesoftware\\brave-browser-nightly\\',
      expectedUserDataDir: 'c:\\users\\alice\\appdata\\local\\bravesoftware\\brave-browser-nightly\\user data',
    })
    expect(resolveBrowserProcessTarget({
      browser: 'chromium',
      browserName: 'Chromium',
      directory: 'C:\\Users\\Alice\\AppData\\Local\\Chromium\\User Data\\Default',
    })).toEqual({
      imageName: 'chrome.exe',
      chromeProduct: 'chromium',
      expectedUserDataDir: 'c:\\users\\alice\\appdata\\local\\chromium\\user data',
    })
    expect(resolveBrowserProcessTarget({
      browser: 'vivaldi',
      browserName: 'Vivaldi',
      directory: 'C:\\Users\\Alice\\AppData\\Local\\Vivaldi\\User Data\\Default',
    })).toEqual({
      imageName: 'vivaldi.exe',
      excludedPathFragments: ['\\vivaldi snapshot\\'],
      expectedUserDataDir: 'c:\\users\\alice\\appdata\\local\\vivaldi\\user data',
    })
    expect(resolveBrowserProcessTarget({
      browser: 'vivaldi',
      browserName: 'Vivaldi Snapshot',
      directory: 'C:\\Users\\Alice\\AppData\\Local\\Vivaldi Snapshot\\User Data\\Default',
    })).toEqual({
      imageName: 'vivaldi.exe',
      requiredPathFragment: '\\vivaldi snapshot\\',
      expectedUserDataDir: 'c:\\users\\alice\\appdata\\local\\vivaldi snapshot\\user data',
    })
    expect(resolveBrowserProcessTarget({
      browser: 'opera',
      browserName: 'Opera',
      directory: 'C:\\Users\\Alice\\AppData\\Roaming\\Opera Software\\Opera Stable',
      localState: 'C:\\Users\\Alice\\AppData\\Roaming\\Opera Software\\Opera Stable\\Local State',
    })).toEqual({
      imageName: 'opera.exe',
      excludedPathFragments: ['\\opera gx\\', '\\opera beta\\', '\\opera developer\\'],
      expectedUserDataDir: 'c:\\users\\alice\\appdata\\roaming\\opera software\\opera stable',
    })
    expect(resolveBrowserProcessTarget({
      browser: 'opera',
      browserName: 'Opera GX',
      directory: 'C:\\Users\\Alice\\AppData\\Roaming\\Opera Software\\Opera GX Stable\\Default',
      localState: 'C:\\Users\\Alice\\AppData\\Roaming\\Opera Software\\Opera GX Stable\\Local State',
    })).toEqual({
      imageName: 'opera.exe',
      requiredPathFragment: '\\opera gx\\',
      expectedUserDataDir: 'c:\\users\\alice\\appdata\\roaming\\opera software\\opera gx stable',
    })
    expect(resolveBrowserProcessTarget({
      browser: 'firefox',
      browserName: 'Mozilla Firefox',
      directory: 'C:\\Users\\Alice\\AppData\\Roaming\\Mozilla\\Firefox\\Profiles\\abc.default',
    })).toEqual({
      imageName: 'firefox.exe',
      expectedProfileDir: 'c:\\users\\alice\\appdata\\roaming\\mozilla\\firefox\\profiles\\abc.default',
    })
    expect(resolveBrowserProcessTarget({
      browser: 'chrome',
      browserName: 'Unknown Browser',
      directory: 'C:\\Temp\\Default',
    })).toBeNull()
    expect(normalizeWindowsPath(' "C:/Users/Alice/User Data/" ')).toBe('c:\\users\\alice\\user data')
    expect(normalizeWindowsPath('C:\\Users\\Alice\\..\\Alice\\User Data\\.')).toBe('c:\\users\\alice\\user data')
  })
})

describe.skipIf(process.platform !== 'win32')('Windows browser close script', () => {
  interface ProcessFixture {
    id: number
    executable?: string
    parentId?: number
    commandLine?: string
    product?: string
    company?: string
  }
  interface CloseFixture {
    processes: ProcessFixture[]
    visiblePid?: number
    mainWindowPid?: number
    closeWindow?: boolean
    visibleAfterCheck?: number
  }

  async function runScript(profile: DiscoveredBrowserProfile, fixture: CloseFixture) {
    const directory = mkdtempSync(join(tmpdir(), 'fy1sync-browser-close-'))
    const scriptPath = join(directory, 'fixture.ps1')
    let stderr = ''
    const waitForUnlock = vi.fn(async () => {})
    const close = browserCloser({
      gracefulTimeoutMs: 250, forceTimeoutMs: 500, waitForUnlock,
      spawn(command, args, options) {
        const script = Buffer.from(args[args.length - 1]!, 'base64').toString('utf16le')
        const requestLine = '$req = ([Console]::In.ReadToEnd()) | ConvertFrom-Json'
        // Replace OS probes and process actions before executing the production script.
        const fixtureScript = String.raw`
$fixture = $env:FY1SYNC_CLOSE_FIXTURE | ConvertFrom-Json
$script:stopped = @()
$script:closeRequested = $false
$script:windowChecks = 0
if ([BrowserCloseNative]::HasVisibleWindow([int[]]@())) { throw 'Unexpected window for empty process list' }
function Get-BrowserProcesses {
  foreach ($item in $fixture.processes) {
    if ($item.id -notin $script:stopped) {
      [pscustomobject]@{ ProcessId = [int]$item.id; ParentId = [int]$item.parentId; Path = $item.executable; Cmd = $item.commandLine }
    }
  }
}
function Get-ExecutableVersion([string]$executable) {
  $item = $fixture.processes | Where-Object { $_.executable -eq $executable } | Select-Object -First 1
  return @{ ProductName = $item.product; CompanyName = $item.company }
}
function Has-VisibleWindow([int[]]$pids) {
  $script:windowChecks++
  $windowOpen = $fixture.visiblePid -in $pids -and -not ($fixture.closeWindow -and $script:closeRequested)
  return ($windowOpen -and $script:windowChecks -gt [int]$fixture.visibleAfterCheck)
}
function Get-Process {
  [CmdletBinding()]
  param([int]$Id)
  $handle = if ($Id -eq $fixture.mainWindowPid) { [IntPtr]1 } else { [IntPtr]::Zero }
  $proc = [pscustomobject]@{ Id = $Id; SessionId = 1; MainWindowHandle = $handle }
  $proc | Add-Member -MemberType ScriptMethod -Name CloseMainWindow -Value {
    [Console]::Error.WriteLine("close:$($this.Id)")
    $script:closeRequested = $true
    return $true
  }
  return $proc
}
function Stop-Process {
  [CmdletBinding()]
  param($InputObject, [switch]$Force)
  $script:stopped += $InputObject.Id
  [Console]::Error.WriteLine("stop:$($InputObject.Id)")
}
`
        if (!script.includes(requestLine)) throw new Error('PowerShell fixture injection point missing')
        // The injected fixture exceeds the Windows process command-line limit.
        writeFileSync(scriptPath, script.replace(requestLine, fixtureScript + requestLine))
        const bootstrap = '& ([scriptblock]::Create([System.IO.File]::ReadAllText($env:FY1SYNC_CLOSE_SCRIPT)))'
        const encoded = Buffer.from(bootstrap, 'utf16le').toString('base64')
        const child = spawnPowerShell(command, [...args.slice(0, -1), encoded], {
          ...options, env: { ...options.env, FY1SYNC_CLOSE_FIXTURE: JSON.stringify(fixture), FY1SYNC_CLOSE_SCRIPT: scriptPath },
        })
        child.stderr?.on('data', chunk => { stderr += chunk.toString('utf8') })
        return child
      },
    })
    let result
    try {
      result = await close(profile, new AbortController().signal)
    } catch (error) {
      throw new Error(stderr || String(error), { cause: error })
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
    return {
      result, waitForUnlock,
      closedPids: Array.from(stderr.matchAll(/^close:(\d+)\r?$/gm), match => Number(match[1])),
      stoppedPids: Array.from(stderr.matchAll(/^stop:(\d+)\r?$/gm), match => Number(match[1])),
    }
  }

  it.each([
    { mainWindowPid: 101, visibleAfterCheck: 0, closedPids: [101] },
    { mainWindowPid: undefined, visibleAfterCheck: 0, closedPids: [] },
    { mainWindowPid: undefined, visibleAfterCheck: 2, closedPids: [] },
  ])('leaves all targets running while any window is visible (%j)', async ({ mainWindowPid, visibleAfterCheck, closedPids }) => {
    const closed = await runScript(edgeProfile, {
      processes: [{ id: 101 }, { id: 102 }], visiblePid: 101, mainWindowPid, visibleAfterCheck,
    })
    expect(closed.result).toEqual({ status: 'window-open', browserName: 'Microsoft Edge' })
    expect(closed.closedPids).toEqual(closedPids)
    expect(closed.stoppedPids).toEqual([])
    expect(closed.waitForUnlock).not.toHaveBeenCalled()
  }, 20_000)

  it('only force-stops the background processes left after the visible window closes', async () => {
    const closed = await runScript(edgeProfile, {
      processes: [{ id: 101 }, { id: 102 }], visiblePid: 101, mainWindowPid: 101, closeWindow: true,
    })
    expect(closed.result.status).toBe('closed')
    expect(closed.closedPids).toEqual([101])
    expect(closed.stoppedPids).toEqual([101, 102])
    expect(closed.waitForUnlock).toHaveBeenCalledOnce()
  }, 20_000)

  it.each([
    { browser: 'chromium', browserName: 'Chromium', install: 'Chromium', stoppedPids: [101, 106, 107] },
    { browser: 'chrome', browserName: 'Google Chrome', install: 'Google\\Chrome', stoppedPids: [102, 108] },
  ] as const)('isolates $browserName using executable identity and the selected data directory', async ({ browser, browserName, install, stoppedPids }) => {
    const local = 'C:\\Users\\Alice\\AppData\\Local'
    const userDataDir = `${local}\\${install}\\User Data`
    const portable = 'D:\\Downloads\\snapshot\\chrome-win\\chrome.exe'
    const closed = await runScript({
      ...edgeProfile, browser, browserName, directory: `${userDataDir}\\Default`, localState: `${userDataDir}\\Local State`,
    }, {
      processes: [
        { id: 101, executable: portable, product: 'Chromium' },
        { id: 102, executable: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe' },
        { id: 103, executable: portable, commandLine: `"${portable}" "--user-data-dir=D:\\Other Profile"` },
        { id: 104, executable: portable, parentId: 103 },
        { id: 105, executable: 'D:\\Other Browser\\chrome.exe' },
        { id: 106, executable: portable, commandLine: `"${portable}" --user-data-dir="${local}\\Chromium\\User Data"` },
        { id: 107, executable: 'D:\\Tools\\snapshot\\chrome.exe', company: 'The Chromium Authors' },
        { id: 108, executable: 'D:\\Tools\\chrome-win\\chrome.exe', product: 'Google Chrome' },
        { id: 109, executable: 'C:\\Program Files\\Google\\Chrome Beta\\Application\\chrome.exe' },
        { id: 110, executable: 'D:\\Other Browser\\chrome.exe', commandLine: `chrome.exe "--user-data-dir=${userDataDir}"` },
        { id: 111, executable: 'D:\\Google\\Chrome\\Application\\chrome.exe', company: 'Other Vendor' },
        { id: 112, executable: 'D:\\Chromium\\Application\\chrome.exe', product: 'Other Browser' },
      ],
    })
    expect(closed.result.status).toBe('closed')
    expect(closed.stoppedPids).toEqual(stoppedPids)
  }, 20_000)
})

describe('browserCloser', () => {
  it('rejects unsupported platforms before spawning', async () => {
    const spawn = vi.fn()
    const close = browserCloser({ platform: 'linux', spawn })
    await expect(close(edgeProfile, new AbortController().signal)).rejects.toMatchObject({ code: 'browser-import-unsupported' })
    expect(spawn).not.toHaveBeenCalled()
  })

  it('sends target payload via stdin and verifies Chromium cookie unlock after closing', async () => {
    let payload: Record<string, unknown> | undefined
    const spawn = mockSpawn((stdin, child) => {
      payload = JSON.parse(stdin)
      child.stdout.end(JSON.stringify({ status: 'closed', initialCount: 4, remainingCount: 0 }))
      child.emit('close', 0)
    })
    const waitForUnlock = vi.fn(async () => {})
    const close = browserCloser({ platform: 'win32', spawn, waitForUnlock })
    const result = await close(edgeProfile, new AbortController().signal)
    expect(result).toEqual({ status: 'closed', browserName: 'Microsoft Edge' })
    expect(payload).toMatchObject({
      imageName: 'msedge.exe',
      requiredPathFragment: null,
      excludedPathFragments: ['\\microsoft\\edge beta\\', '\\microsoft\\edge dev\\', '\\microsoft\\edge sxs\\'],
      expectedUserDataDir: 'c:\\users\\alice\\appdata\\local\\microsoft\\edge\\user data',
      expectedProfileDir: null,
      gracefulTimeoutMs: 5000,
      backgroundFlushGraceMs: 2500,
    })
    const encoded = (spawn.mock.calls[0] as unknown as [string, string[]])[1][3]!
    expect(encoded.length).toBeLessThan(32_500)
    const script = Buffer.from(encoded, 'base64').toString('utf16le')
    expect(script).toContain("status = 'window-open'")
    expect(script).toContain('Get-FirefoxProfileDir')
    expect(script).toContain('[System.IO.Path]::GetFullPath')
    expect(script).toContain('$backgroundFlushGraceMs')
    expect(waitForUnlock).toHaveBeenCalledWith(edgeProfile.database, expect.any(AbortSignal))
  })

  it('closes Brave channels using brave.exe and waits for Chromium cookie unlock', async () => {
    const braveProfile: DiscoveredBrowserProfile = {
      id: 'b'.repeat(32),
      browser: 'brave',
      browserName: 'Brave',
      name: '默认',
      isDefault: true,
      directory: 'C:\\Users\\Alice\\AppData\\Local\\BraveSoftware\\Brave-Browser\\User Data\\Default',
      database: 'C:\\Users\\Alice\\AppData\\Local\\BraveSoftware\\Brave-Browser\\User Data\\Default\\Network\\Cookies',
      localState: 'C:\\Users\\Alice\\AppData\\Local\\BraveSoftware\\Brave-Browser\\User Data\\Local State',
    }
    let payload: Record<string, unknown> | undefined
    const spawn = mockSpawn((stdin, child) => {
      payload = JSON.parse(stdin)
      child.stdout.end(JSON.stringify({ status: 'closed', initialCount: 3, remainingCount: 0 }))
      child.emit('close', 0)
    })
    const waitForUnlock = vi.fn(async () => {})
    const result = await browserCloser({ platform: 'win32', spawn, waitForUnlock })(braveProfile, new AbortController().signal)
    expect(result).toEqual({ status: 'closed', browserName: 'Brave' })
    expect(payload).toMatchObject({
      imageName: 'brave.exe',
      requiredPathFragment: null,
      excludedPathFragments: ['\\bravesoftware\\brave-browser-beta\\', '\\bravesoftware\\brave-browser-nightly\\'],
      expectedUserDataDir: 'c:\\users\\alice\\appdata\\local\\bravesoftware\\brave-browser\\user data',
    })
    expect(waitForUnlock).toHaveBeenCalledWith(braveProfile.database, expect.any(AbortSignal))
  })

  it('skips unlock verification when the browser is not running or for Firefox', async () => {
    const waitForUnlock = vi.fn(async () => {})
    const notRunningSpawn = mockSpawn((_stdin, child) => {
      child.stdout.end(JSON.stringify({ status: 'not-running', initialCount: 0, remainingCount: 0 }))
      child.emit('close', 0)
    })
    expect(await browserCloser({ platform: 'win32', spawn: notRunningSpawn, waitForUnlock })(edgeProfile, new AbortController().signal))
      .toEqual({ status: 'not-running', browserName: 'Microsoft Edge' })
    expect(waitForUnlock).not.toHaveBeenCalled()

    const firefoxSpawn = mockSpawn((_stdin, child) => {
      child.stdout.end(JSON.stringify({ status: 'closed', initialCount: 1, remainingCount: 0 }))
      child.emit('close', 0)
    })
    const firefoxProfile: DiscoveredBrowserProfile = {
      id: 'f'.repeat(32), browser: 'firefox', browserName: 'Mozilla Firefox', name: 'default', isDefault: true,
      directory: 'C:\\Users\\Alice\\AppData\\Roaming\\Mozilla\\Firefox\\Profiles\\default',
      database: 'C:\\Users\\Alice\\AppData\\Roaming\\Mozilla\\Firefox\\Profiles\\default\\cookies.sqlite',
    }
    expect(await browserCloser({ platform: 'win32', spawn: firefoxSpawn, waitForUnlock })(firefoxProfile, new AbortController().signal))
      .toEqual({ status: 'closed', browserName: 'Mozilla Firefox' })
    expect(waitForUnlock).not.toHaveBeenCalled()
  })

  it('surfaces browser-import-close-failed when processes remain, the script fails, or unlock fails', async () => {
    const remainingSpawn = mockSpawn((_stdin, child) => {
      child.stdout.end(JSON.stringify({ status: 'failed', initialCount: 2, remainingCount: 1 }))
      child.emit('close', 0)
    })
    await expect(browserCloser({ platform: 'win32', spawn: remainingSpawn, waitForUnlock: async () => {} })(edgeProfile, new AbortController().signal))
      .rejects.toMatchObject({ code: 'browser-import-close-failed' })

    const unlockFailSpawn = mockSpawn((_stdin, child) => {
      child.stdout.end(JSON.stringify({ status: 'closed', initialCount: 1, remainingCount: 0 }))
      child.emit('close', 0)
    })
    const failUnlock = vi.fn(async () => { throw new BrowserImportError('browser-import-close-failed') })
    await expect(browserCloser({ platform: 'win32', spawn: unlockFailSpawn, waitForUnlock: failUnlock })(edgeProfile, new AbortController().signal))
      .rejects.toMatchObject({ code: 'browser-import-close-failed' })
  })

  it('kills the helper process and rejects with cancellation when aborted', async () => {
    let killMock!: ReturnType<typeof vi.fn>
    const spawn = mockSpawn((_stdin, child) => { killMock = child.kill })
    const controller = new AbortController()
    const promise = browserCloser({ platform: 'win32', spawn, waitForUnlock: async () => {} })(edgeProfile, controller.signal)
    await vi.waitFor(() => expect(killMock).toBeTypeOf('function'))
    controller.abort()
    await expect(promise).rejects.toMatchObject({ code: 'browser-import-cancelled' })
    expect(killMock).toHaveBeenCalledOnce()
  })
})
