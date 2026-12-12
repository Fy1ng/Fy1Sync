import { describe, expect, it, vi } from 'vitest'
import {
  classifyBrowserIdentifier,
  detectDefaultBrowser,
  parseWindowsProgId,
  toLoginBrowserKind,
} from './defaultBrowser'

describe('defaultBrowser', () => {
  it('classifies Windows ProgIds, executable paths, macOS apps, and Linux desktop entries accurately', () => {
    expect(classifyBrowserIdentifier('ChromeHTML')).toBe('chrome')
    expect(classifyBrowserIdentifier('MSEdgeHTM')).toBe('edge')
    expect(classifyBrowserIdentifier('MSEdgeBHTML')).toBe('edge')
    expect(classifyBrowserIdentifier('FirefoxURL-308046B0AF4A39CB')).toBe('firefox')
    expect(classifyBrowserIdentifier('BraveHTML')).toBe('brave')
    expect(classifyBrowserIdentifier('VivaldiHTM.ABC')).toBe('vivaldi')
    expect(classifyBrowserIdentifier('OperaStable')).toBe('opera')
    expect(classifyBrowserIdentifier('OperaGXStable')).toBe('opera')
    expect(classifyBrowserIdentifier('ChromiumHTM')).toBe('chromium')

    expect(classifyBrowserIdentifier('C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe')).toBe('edge')
    expect(classifyBrowserIdentifier('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')).toBe('chrome')
    expect(classifyBrowserIdentifier('/Applications/Firefox.app/Contents/MacOS/firefox')).toBe('firefox')
    expect(classifyBrowserIdentifier('brave-browser.desktop')).toBe('brave')
    expect(classifyBrowserIdentifier('org.mozilla.firefox.desktop')).toBe('firefox')

    // Unsupported or non-standard browsers return undefined for graceful fallback.
    expect(classifyBrowserIdentifier('/Applications/Safari.app')).toBeUndefined()
    expect(classifyBrowserIdentifier('360seURL')).toBeUndefined()
    expect(classifyBrowserIdentifier('C:\\Users\\Chrome\\AppData\\Local\\360se\\360se.exe')).toBeUndefined()
    expect(classifyBrowserIdentifier('C:\\Users\\Chrome.app\\Tools\\unknown.exe')).toBeUndefined()
    expect(classifyBrowserIdentifier('')).toBeUndefined()
  })

  it('narrows ImportBrowser to supported standalone LoginBrowserKind', () => {
    expect(toLoginBrowserKind('chrome')).toBe('chrome')
    expect(toLoginBrowserKind('edge')).toBe('edge')
    expect(toLoginBrowserKind('firefox')).toBe('firefox')
    expect(toLoginBrowserKind('brave')).toBeUndefined()
    expect(toLoginBrowserKind('opera')).toBeUndefined()
    expect(toLoginBrowserKind(undefined)).toBeUndefined()
  })

  it('prefers Windows 11 UserChoiceLatest\\ProgId over stale legacy UserChoice', async () => {
    const runRegistry = vi.fn(async (_file: string, args: readonly string[]) => {
      const key = args[1] ?? ''
      if (key.endsWith('UserChoiceLatest\\ProgId')) {
        return { stdout: '\r\nHKEY_CURRENT_USER\\...\\UserChoiceLatest\\ProgId\r\n    ProgId    REG_SZ    ChromeHTML\r\n' }
      }
      return { stdout: '\r\nHKEY_CURRENT_USER\\...\\UserChoice\r\n    ProgId    REG_SZ    MSEdgeHTM\r\n' }
    })

    const detected = await detectDefaultBrowser({ platform: 'win32', runRegistry })
    expect(detected).toBe('chrome')
    expect(runRegistry).toHaveBeenCalledTimes(1)
    expect(parseWindowsProgId('    ProgId    REG_SZ    FirefoxURL-123\r\n')).toBe('FirefoxURL-123')
  })

  it('stops at authoritative UserChoiceLatest when it names an unsupported browser instead of reading stale UserChoice', async () => {
    const runRegistry = vi.fn(async (_file: string, args: readonly string[]) => {
      const key = args[1] ?? ''
      if (key.endsWith('UserChoiceLatest\\ProgId')) {
        return { stdout: '    ProgId    REG_SZ    360seURL\r\n' }
      }
      return { stdout: '    ProgId    REG_SZ    MSEdgeHTM\r\n' }
    })
    const getApplicationInfoForProtocol = vi.fn(async () => ({ name: '360 Secure Browser', path: 'C:\\360\\360se.exe' }))

    const detected = await detectDefaultBrowser({ platform: 'win32', runRegistry, getApplicationInfoForProtocol })
    expect(detected).toBeUndefined()
    expect(runRegistry).toHaveBeenCalledTimes(1)
  })

  it('falls back to legacy UserChoice and protocol app info on Windows when UserChoiceLatest is missing', async () => {
    const runRegistry = vi.fn(async (_file: string, args: readonly string[]) => {
      const key = args[1] ?? ''
      if (key.endsWith('UserChoiceLatest\\ProgId')) throw new Error('ENOENT')
      return { stdout: '    ProgId    REG_SZ    MSEdgeHTM\r\n' }
    })
    expect(await detectDefaultBrowser({ platform: 'win32', runRegistry })).toBe('edge')

    const failingRegistry = vi.fn(async () => { throw new Error('blocked') })
    const detectedFromProtocol = await detectDefaultBrowser({
      platform: 'win32',
      runRegistry: failingRegistry,
      getApplicationInfoForProtocol: async () => ({ name: 'Mozilla Firefox', path: 'C:\\Program Files\\Mozilla Firefox\\firefox.exe' }),
    })
    expect(detectedFromProtocol).toBe('firefox')
  })

  it('uses Electron protocol lookup on macOS/Linux and fails open on errors or timeouts', async () => {
    expect(await detectDefaultBrowser({
      platform: 'darwin',
      getApplicationInfoForProtocol: async () => ({ name: 'Microsoft Edge', path: '/Applications/Microsoft Edge.app' }),
    })).toBe('edge')

    expect(await detectDefaultBrowser({
      platform: 'linux',
      getApplicationInfoForProtocol: async () => { throw new Error('xdg failure') },
      getApplicationNameForProtocol: () => 'google-chrome.desktop',
    })).toBe('chrome')

    expect(await detectDefaultBrowser({
      platform: 'darwin',
      timeoutMs: 200,
      getApplicationInfoForProtocol: () => new Promise(() => {}),
    })).toBeUndefined()
  })
})
