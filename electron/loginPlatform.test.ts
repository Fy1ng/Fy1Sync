import fs from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { findSystemBrowser, findSystemChrome, findSystemEdge, findSystemFirefox } from './login'

afterEach(() => vi.restoreAllMocks())

function installed(files: string[]) {
  return vi.spyOn(fs, 'statSync').mockImplementation(file => {
    if (!files.includes(String(file))) throw new Error('not installed')
    return { isFile: () => true } as ReturnType<typeof fs.statSync>
  })
}

describe('macOS Chrome discovery', () => {
  const systemChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  const userChrome = '/Users/fixture/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'

  it('uses a per-user Applications installation when there is no system installation', () => {
    const stat = installed([userChrome])
    expect(findSystemChrome({ HOME: '/Users/fixture' }, 'darwin')).toBe(userChrome)
    expect(stat.mock.calls.map(([file]) => file)).toEqual([systemChrome, userChrome])
  })

  it('prefers the system application and does not search relative home paths', () => {
    const stat = installed([systemChrome, userChrome])
    expect(findSystemChrome({ HOME: '/Users/fixture' }, 'darwin')).toBe(systemChrome)
    stat.mockClear()
    stat.mockImplementation(() => { throw new Error('not installed') })
    expect(findSystemChrome({ HOME: 'relative-user' }, 'darwin')).toBeUndefined()
    expect(stat).toHaveBeenCalledExactlyOnceWith(systemChrome)
  })
})

describe('Chrome -> Edge -> Firefox fallback discovery', () => {
  const winEnv = {
    ProgramFiles: 'C:\\Program Files',
    'ProgramFiles(x86)': 'C:\\Program Files (x86)',
    LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local',
  }
  const winChrome = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
  const winEdgeX86 = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
  const winFirefox = 'C:\\Program Files\\Mozilla Firefox\\firefox.exe'

  it('prefers Chrome over Edge and Firefox when multiple browsers are installed on Windows', () => {
    installed([winChrome, winEdgeX86, winFirefox])
    expect(findSystemBrowser(winEnv, 'win32')).toEqual({ kind: 'chrome', executable: winChrome })
  })

  it('respects preferred OS default browser when installed and falls back cleanly when missing', () => {
    installed([winChrome, winEdgeX86, winFirefox])
    expect(findSystemBrowser(winEnv, 'win32', 'edge')).toEqual({ kind: 'edge', executable: winEdgeX86 })
    expect(findSystemBrowser(winEnv, 'win32', 'firefox')).toEqual({ kind: 'firefox', executable: winFirefox })

    installed([winChrome, winEdgeX86])
    expect(findSystemBrowser(winEnv, 'win32', 'firefox')).toEqual({ kind: 'chrome', executable: winChrome })
  })

  it('falls back to Edge when Chrome is absent on Windows', () => {
    installed([winEdgeX86, winFirefox])
    expect(findSystemEdge(winEnv, 'win32')).toBe(winEdgeX86)
    expect(findSystemBrowser(winEnv, 'win32')).toEqual({ kind: 'edge', executable: winEdgeX86 })
  })

  it('falls back to Firefox when neither Chrome nor Edge is installed across platforms', () => {
    installed([winFirefox])
    expect(findSystemFirefox(winEnv, 'win32')).toBe(winFirefox)
    expect(findSystemBrowser(winEnv, 'win32')).toEqual({ kind: 'firefox', executable: winFirefox })

    const macFirefox = '/Users/fixture/Applications/Firefox.app/Contents/MacOS/firefox'
    installed([macFirefox])
    expect(findSystemBrowser({ HOME: '/Users/fixture' }, 'darwin')).toEqual({ kind: 'firefox', executable: macFirefox })

    installed(['/usr/bin/microsoft-edge-stable', '/usr/bin/firefox'])
    expect(findSystemBrowser({}, 'linux')).toEqual({ kind: 'edge', executable: '/usr/bin/microsoft-edge-stable' })

    installed(['/usr/bin/firefox'])
    expect(findSystemBrowser({}, 'linux')).toEqual({ kind: 'firefox', executable: '/usr/bin/firefox' })
  })

  it('returns undefined when none of Chrome, Edge, or Firefox is installed', () => {
    installed([])
    expect(findSystemBrowser(winEnv, 'win32')).toBeUndefined()
    expect(findSystemBrowser({ HOME: 'relative-user' }, 'darwin')).toBeUndefined()
    expect(findSystemBrowser({}, 'linux')).toBeUndefined()
  })

  it('falls back from default Firefox to installed Chrome/Edge when an HTTPS proxy is configured, while keeping Firefox if it is the only browser', () => {
    const httpsProxy = { kind: 'proxy' as const, proxyUrl: 'https://proxy.example:443' }
    const socks5Proxy = { kind: 'proxy' as const, proxyUrl: 'socks5://127.0.0.1:1080' }
    const edgePath = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
    const firefoxPath = 'C:\\Program Files\\Mozilla Firefox\\firefox.exe'

    installed([edgePath, firefoxPath])
    // SOCKS5 is supported by Firefox -> honors preferred Firefox.
    expect(findSystemBrowser(winEnv, 'win32', 'firefox', socks5Proxy)).toEqual({ kind: 'firefox', executable: firefoxPath })
    // HTTPS proxy is unsupported by Firefox -> falls back to installed Edge instead of failing.
    expect(findSystemBrowser(winEnv, 'win32', 'firefox', httpsProxy)).toEqual({ kind: 'edge', executable: edgePath })

    // If only Firefox is installed, return Firefox so driver surfaces proxy-unsupported rather than chrome-not-found.
    installed([firefoxPath])
    expect(findSystemBrowser(winEnv, 'win32', 'firefox', httpsProxy)).toEqual({ kind: 'firefox', executable: firefoxPath })
  })
})
