import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import { CookieStore, filterStorableBrowserCookies, hasAuthenticationCookies, isLoginPlatform, isStorableBrowserCookie, LOGIN_PLATFORMS, douyinBrowserCookieFingerprint, validAccountIdentity } from './cookies'
import type { BrowserCookie, BrowserAccountIdentity, CookieHeaderPlatform, CookieScopeProvenance, CookieStoreOptions, LoginBrowserKind, LoginCookieSession, LoginPlatform, LoginResult, LoginStatus, TemporaryCookieControls, YoutubeCookieRotationHook, YoutubeCookieSession } from './cookies'
import { assertRegularPath, containedPath, powershellEnvironment } from './privateStorage'
import type { EmbeddedLoginDriver } from './embeddedLoginContracts'
import { diagnosticDetails } from '../server/errorDetails'
import { douyinCookieFingerprint, parseDouyinSigningSnapshot, type DouyinSigningLookup, type DouyinSigningMaterial, type DouyinSigningSnapshot } from '../server/douyin/signingMaterial'
import { proxyUrlHasCredentials, validMediaProxyUrl, type MediaNetworkOptions } from '../server/mediaNetworkOptions'
import type { DouyinSigningStore } from './douyinSigningStore'
import type { YouTubeCookieRotatorLike } from './youtubeCookieRotator'

export type { LoginBrowserKind, LoginPlatform, LoginResult, LoginSource, LoginStatus, PlatformLoginStatus } from './cookies'
export type LoginDestination = 'yuba' | `room:${string}` | `fish-act:${string}`

export type LoginErrorCode = 'chrome-not-found' | 'login-busy' | 'login-cancelled' | 'login-failed' | 'login-incomplete' | 'cookie-storage-failed' | 'proxy-unsupported'
export class LoginError extends Error {
  readonly detail?: import('../src/core/errorDetails').ErrorDetails
  constructor(readonly code: LoginErrorCode, platform?: LoginPlatform, cause?: unknown) {
    super(platform === 'douyin' && code === 'login-failed'
      ? '抖音登录未完成，请在应用内重试'
      : platform === 'youtube' && code === 'login-incomplete'
        ? 'YouTube 登录未完成，原账号已保留。请在弹出的浏览器窗口完成登录后再关闭该窗口；如页面加载不出内容，请先确认系统代理或 YouTube 专用代理已生效'
        : { 'chrome-not-found': '未找到系统 Chrome、Edge 或 Firefox 浏览器，请先安装其中之一后重试',
          'login-busy': '该平台正在登录，请先关闭已有的登录页面', 'login-cancelled': '登录已取消',
          'login-failed': '平台登录或账号读取失败，请关闭此平台的登录页面后重试',
          'login-incomplete': '登录未完成，原账号已保留，请重试',
          'cookie-storage-failed': '登录信息保存失败，请重试',
          'proxy-unsupported': '当前 YouTube 自定义代理包含鉴权或不被所选登录浏览器支持，请改用无鉴权的本地 HTTP/SOCKS5 代理或换用 Chrome/Edge 后重试' }[code])
    this.name = 'LoginError'
    if (cause !== undefined) this.detail = diagnosticDetails(cause)
  }
}

export interface SystemLoginBrowser {
  kind: LoginBrowserKind
  executable: string
}

export interface BrowserLoginDriver {
  login(executable: string, profile: string, platform: LoginPlatform, signal: AbortSignal, destination?: LoginDestination, browser?: LoginBrowserKind): Promise<BrowserCookie[]>
  resolveProxy?(platform: LoginPlatform): LoginBrowserProxy | undefined | Promise<LoginBrowserProxy | undefined>
}
export interface LoginManagerOptions extends CookieStoreOptions {
  driver?: BrowserLoginDriver
  embeddedDriver?: EmbeddedLoginDriver
  chromeExecutable?: string
  findChrome?: () => string | undefined
  findBrowser?: () => SystemLoginBrowser | undefined
  detectDefaultBrowser?: () => Promise<LoginBrowserKind | undefined>
  store?: CookieStore
  douyinSigning?: Pick<DouyinSigningStore,'save'|'load'|'clear'|'dispose'>
  youtubeRotator?: YouTubeCookieRotatorLike
  /** Reads the nickname and avatar of the account behind verified cookies; null when signed out. */
  identify?: (platform: LoginPlatform, cookies: BrowserCookie[], signal: AbortSignal) => Promise<unknown>
}
const IDENTIFIED_PLATFORMS: readonly LoginPlatform[] = ['douyu', 'bilibili', 'huya', 'douyin', 'twitch']
const IDENTITY_TIMEOUT_MS = 4000
const IDENTITY_RETRY_SECONDS = 300

function firstInstalledExecutable(candidates: readonly string[]): string | undefined {
  return candidates.find(candidate => { try { return fs.statSync(candidate).isFile() } catch { return false } })
}

export function findSystemChrome(environment: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | undefined {
  const candidates = platform === 'win32' ? [
    path.win32.join(environment.ProgramFiles || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.win32.join(environment['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    ...(environment.LOCALAPPDATA ? [path.win32.join(environment.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe')] : []),
  ] : platform === 'darwin' ? [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    ...(environment.HOME && path.posix.isAbsolute(environment.HOME)
      ? [path.posix.join(environment.HOME, 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome')] : []),
  ]
    : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/opt/google/chrome/chrome']
  return firstInstalledExecutable(candidates)
}

export function findSystemEdge(environment: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | undefined {
  const candidates = platform === 'win32' ? [
    path.win32.join(environment['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.win32.join(environment.ProgramFiles || 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    ...(environment.LOCALAPPDATA ? [path.win32.join(environment.LOCALAPPDATA, 'Microsoft', 'Edge', 'Application', 'msedge.exe')] : []),
  ] : platform === 'darwin' ? [
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    ...(environment.HOME && path.posix.isAbsolute(environment.HOME)
      ? [path.posix.join(environment.HOME, 'Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge')] : []),
  ]
    : ['/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable', '/opt/microsoft/msedge/msedge']
  return firstInstalledExecutable(candidates)
}

export function findSystemFirefox(environment: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | undefined {
  const candidates = platform === 'win32' ? [
    path.win32.join(environment.ProgramFiles || 'C:\\Program Files', 'Mozilla Firefox', 'firefox.exe'),
    path.win32.join(environment['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Mozilla Firefox', 'firefox.exe'),
    ...(environment.LOCALAPPDATA ? [path.win32.join(environment.LOCALAPPDATA, 'Mozilla Firefox', 'firefox.exe')] : []),
  ] : platform === 'darwin' ? [
    '/Applications/Firefox.app/Contents/MacOS/firefox',
    ...(environment.HOME && path.posix.isAbsolute(environment.HOME)
      ? [path.posix.join(environment.HOME, 'Applications/Firefox.app/Contents/MacOS/firefox')] : []),
  ]
    : ['/usr/bin/firefox', '/opt/firefox/firefox']
  return firstInstalledExecutable(candidates)
}

export function findSystemBrowser(
  environment: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  preferred?: LoginBrowserKind,
  proxy?: LoginBrowserProxy,
): SystemLoginBrowser | undefined {
  const order: LoginBrowserKind[] = preferred
    ? [preferred, ...(['chrome', 'edge', 'firefox'] as const).filter(kind => kind !== preferred)]
    : ['chrome', 'edge', 'firefox']
  let fallback: SystemLoginBrowser | undefined
  for (const kind of order) {
    const executable = kind === 'chrome'
      ? findSystemChrome(environment, platform)
      : kind === 'edge'
        ? findSystemEdge(environment, platform)
        : findSystemFirefox(environment, platform)
    if (!executable) continue
    const candidate: SystemLoginBrowser = { kind, executable }
    if (!proxy || browserSupportsLoginProxy(kind, proxy)) return candidate
    if (!fallback) fallback = candidate
  }
  return fallback
}

const CHROME_FLAGS = ['--no-first-run', '--no-default-browser-check', '--disable-sync', '--disable-background-mode']
/** Disable Chromium DBSC on disposable YouTube login profiles so Google does not issue 10-minute TPM-bound cookies. */
export const YOUTUBE_CHROMIUM_DISABLE_DBSC_FLAG =
  '--disable-features=EnableBoundSessionCredentials,DeviceBoundSessions,DeviceBoundSessionsForRestrictedSites'

export type LoginBrowserProxy =
  | { kind: 'direct' }
  | { kind: 'proxy'; proxyUrl: string }
  | { kind: 'unsupported' }

/** Align standalone YouTube login egress with Fy1Sync's explicit YouTube media routing without ever exposing credentials. */
export function resolveLoginBrowserProxy(
  media: Readonly<MediaNetworkOptions>,
  platform: LoginPlatform,
): LoginBrowserProxy | undefined {
  if (platform !== 'youtube') return undefined
  if (media.routing === 'direct') return { kind: 'direct' }
  const explicit = media.routing === 'custom'
    ? media.proxyUrl
    : media.routing === 'platform' && media.youtubeProxyUrl
      ? media.youtubeProxyUrl
      : undefined
  if (explicit === undefined) return undefined
  if (!validMediaProxyUrl(explicit) || proxyUrlHasCredentials(explicit)) return { kind: 'unsupported' }
  return { kind: 'proxy', proxyUrl: explicit }
}

function parseUncredentialedBrowserProxy(proxyUrl: string): { scheme: 'http' | 'https' | 'socks5'; hostname: string; bareHost: string; port: number } {
  if (!validMediaProxyUrl(proxyUrl) || proxyUrlHasCredentials(proxyUrl)) {
    throw new LoginError('proxy-unsupported', 'youtube')
  }
  const url = new URL(proxyUrl)
  const scheme = url.protocol === 'https:' ? 'https' : url.protocol === 'socks5:' ? 'socks5' : url.protocol === 'http:' ? 'http' : null
  if (!scheme) throw new LoginError('proxy-unsupported', 'youtube')
  const defaultPort = scheme === 'https' ? 443 : scheme === 'socks5' ? 1080 : 80
  const port = url.port ? Number(url.port) : defaultPort
  const hostname = url.hostname
  const bareHost = hostname.replace(/^\[|\]$/g, '')
  if (!bareHost || /[\s\x00-\x1f\x7f;,"']/.test(hostname) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new LoginError('proxy-unsupported', 'youtube')
  }
  return { scheme, hostname, bareHost, port }
}

export function browserSupportsLoginProxy(browser: LoginBrowserKind, proxy: LoginBrowserProxy | undefined): boolean {
  if (!proxy || proxy.kind === 'direct') return true
  if (proxy.kind === 'unsupported') return false
  try {
    const { scheme } = parseUncredentialedBrowserProxy(proxy.proxyUrl)
    return !(browser === 'firefox' && scheme === 'https')
  } catch {
    return false
  }
}

export function formatChromiumProxyArgs(proxy: LoginBrowserProxy | undefined): string[] {
  if (!proxy) return []
  if (proxy.kind === 'direct') return ['--no-proxy-server']
  if (proxy.kind === 'unsupported') throw new LoginError('proxy-unsupported', 'youtube')
  const { scheme, hostname, port } = parseUncredentialedBrowserProxy(proxy.proxyUrl)
  return [`--proxy-server=${scheme}://${hostname}:${port}`]
}

export function formatFirefoxProxyPrefs(proxy: LoginBrowserProxy | undefined): string[] {
  if (!proxy) return []
  if (proxy.kind === 'direct') return ['user_pref("network.proxy.type", 0);']
  if (proxy.kind === 'unsupported') throw new LoginError('proxy-unsupported', 'youtube')
  const { scheme, bareHost, port } = parseUncredentialedBrowserProxy(proxy.proxyUrl)
  if (scheme === 'https') throw new LoginError('proxy-unsupported', 'youtube')
  if (scheme === 'socks5') {
    return [
      'user_pref("network.proxy.type", 1);',
      `user_pref("network.proxy.socks", ${JSON.stringify(bareHost)});`,
      `user_pref("network.proxy.socks_port", ${port});`,
      'user_pref("network.proxy.socks_version", 5);',
      'user_pref("network.proxy.socks_remote_dns", true);',
    ]
  }
  return [
    'user_pref("network.proxy.type", 1);',
    `user_pref("network.proxy.http", ${JSON.stringify(bareHost)});`,
    `user_pref("network.proxy.http_port", ${port});`,
    `user_pref("network.proxy.ssl", ${JSON.stringify(bareHost)});`,
    `user_pref("network.proxy.ssl_port", ${port});`,
  ]
}

const FIREFOX_PREFS = [
  'user_pref("browser.shell.checkDefaultBrowser", false);',
  'user_pref("datareporting.policy.dataSubmissionPolicyBypassNotification", true);',
  'user_pref("trailhead.firstrun.didSeeAboutWelcome", true);',
  'user_pref("browser.aboutwelcome.enabled", false);',
  'user_pref("browser.startup.homepage_override.mstone", "ignore");',
  'user_pref("browser.tabs.warnOnClose", false);',
  'user_pref("browser.warnOnQuitShortcut", false);',
  '',
].join('\n')
type SpawnChrome = (executable: string, args: string[], options: SpawnOptions) => ChildProcess
export interface ChromeLoginDriverOptions {
  spawn?: SpawnChrome
  platform?: NodeJS.Platform
  hasWindow?: (pid: number, signal?: AbortSignal) => boolean | Promise<boolean>
  killTree?: (child: ChildProcess) => Promise<void>
  resolveProxy?: (platform: LoginPlatform) => LoginBrowserProxy | undefined | Promise<LoginBrowserProxy | undefined>
  loginTimeoutMs?: number
  cookieTimeoutMs?: number
  windowPollMs?: number
  releaseDelayMs?: number
  windowCloseGraceMs?: number
  gracefulExitTimeoutMs?: number
  cookieReadAttempts?: number
  cookieRetryMs?: number
}

function cancelled(signal: AbortSignal): void { if (signal.aborted) throw new LoginError('login-cancelled') }
function isLoginDestination(platform: LoginPlatform, destination: unknown): boolean {
  return destination === undefined || (platform === 'douyu' && (destination === 'yuba'
    || (typeof destination === 'string' && /^(room|fish-act):[1-9][0-9]{0,11}$/.test(destination))))
}
function delay(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    cancelled(signal)
    const onAbort = () => { clearTimeout(timer); reject(new LoginError('login-cancelled')) }
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve() }, milliseconds)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export class ChromeLoginDriver implements BrowserLoginDriver {
  private readonly spawn: SpawnChrome
  private readonly platform: NodeJS.Platform
  constructor(private readonly options: ChromeLoginDriverOptions = {}) {
    this.spawn = options.spawn ?? spawn
    this.platform = options.platform ?? process.platform
  }

  private async hasWindow(pid: number, signal: AbortSignal): Promise<boolean | null> {
    cancelled(signal)
    if (this.options.hasWindow) return this.options.hasWindow(pid, signal)
    const executable = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    return await new Promise<boolean | null>((resolve, reject) => {
      let child: ChildProcess
      try {
        child = this.spawn(executable, ['-NoProfile', '-NonInteractive', '-Command',
          `$p = Get-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue; if ($p -and $p.MainWindowHandle -ne 0) { 'yes' } else { 'no' }`], {
          shell: false, windowsHide: true, env: powershellEnvironment(), stdio: ['ignore', 'pipe', 'ignore'],
        })
      } catch {
        resolve(null)
        return
      }
      let output = ''
      let settled = false
      const finish = (error?: LoginError, value: boolean | null = null) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        if (error) reject(error)
        else resolve(value)
      }
      const onAbort = () => { child.kill(); finish(new LoginError('login-cancelled')) }
      // Never abort a live browser login when AV/EDR blocks or stalls PowerShell; degrade to waiting for browser exit.
      const timer = setTimeout(() => { child.kill(); finish(undefined, null) }, 15_000)
      signal.addEventListener('abort', onAbort, { once: true })
      child.stdout?.on('data', (chunk: Buffer) => {
        output += chunk.toString('utf8')
        if (output.length > 1024) { child.kill(); finish(undefined, null) }
      })
      child.once('error', () => finish(undefined, null))
      child.once('close', code => {
        if (code !== 0) { finish(undefined, null); return }
        const trimmed = output.trim()
        finish(undefined, trimmed === 'yes' ? true : trimmed === 'no' ? false : null)
      })
      if (signal.aborted) onAbort()
    })
  }

  private async allowNormalExit(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return
    await new Promise<void>(resolve => {
      const finish = () => { clearTimeout(timer); child.removeListener('exit', finish); resolve() }
      const timer = setTimeout(finish, this.options.gracefulExitTimeoutMs ?? 5_000)
      child.once('exit', finish)
    })
  }

  private async killTree(child: ChildProcess): Promise<void> {
    if (this.options.killTree) return await this.options.killTree(child)
    if (child.exitCode !== null || child.signalCode !== null || !child.pid) return
    if (this.platform === 'win32') {
      await new Promise<void>(resolve => {
        const killer = this.spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { shell: false, windowsHide: true, stdio: 'ignore' })
        const timer = setTimeout(() => { killer.kill(); resolve() }, 5_000)
        const finish = () => { clearTimeout(timer); resolve() }
        killer.once('error', finish)
        killer.once('exit', finish)
      })
    } else {
      try { process.kill(-child.pid, 'SIGKILL') } catch { child.kill('SIGKILL') }
    }
    if (child.exitCode !== null || child.signalCode !== null) return
    await new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout>
      const exited = () => { clearTimeout(timer); resolve() }
      child.once('exit', exited)
      timer = setTimeout(() => {
        child.kill('SIGKILL')
        timer = setTimeout(() => { child.removeListener('exit', exited); reject(new LoginError('login-failed')) }, 2_000)
      }, 2_000)
    })
  }

  private async waitForLoginWindow(child: ChildProcess, signal: AbortSignal): Promise<void> {
    let exited = child.exitCode !== null || child.signalCode !== null
    let failed = false
    let stoppingAfterClose = false
    const onExit = (code: number | null) => { exited = true; failed = !stoppingAfterClose && code !== 0 && code !== null }
    const onError = () => { exited = true; failed = true }
    child.on('exit', onExit)
    child.on('error', onError)
    let sawWindow = false
    let disappearedAt = 0
    let windowProbeUnavailable = false
    const deadline = Date.now() + (this.options.loginTimeoutMs ?? 30 * 60_000)
    try {
      while (!exited) {
        cancelled(signal)
        if (Date.now() >= deadline) throw new LoginError('login-failed')
        await delay(this.options.windowPollMs ?? 2_000, signal)
        if (exited) break
        if (this.platform !== 'win32' || windowProbeUnavailable) continue
        if (!child.pid) throw new LoginError('login-failed')
        const visible = await this.hasWindow(child.pid, signal)
        cancelled(signal)
        if (exited) break
        if (visible === null) { windowProbeUnavailable = true; disappearedAt = 0; continue }
        if (visible) { sawWindow = true; disappearedAt = 0; continue }
        if (!sawWindow) continue
        if (!disappearedAt) { disappearedAt = Date.now(); continue }
        // Give Chrome time to persist profile data after its final visible window closes.
        if (Date.now() - disappearedAt >= (this.options.windowCloseGraceMs ?? 15_000)) {
          stoppingAfterClose = true
          await this.killTree(child)
          break
        }
      }
      cancelled(signal)
      if (failed) throw new LoginError('login-failed')
    } finally {
      child.removeListener('exit', onExit)
      child.removeListener('error', onError)
    }
  }

  private async readCookies(executable: string, profile: string, platform: LoginPlatform, signal: AbortSignal, extraArgs: readonly string[] = []): Promise<BrowserCookie[]> {
    cancelled(signal)
    const child = this.spawn(executable, [`--user-data-dir=${profile}`, ...CHROME_FLAGS, ...extraArgs, '--disable-background-networking', '--headless=new', '--remote-debugging-pipe', 'about:blank'], {
      shell: false, detached: this.platform !== 'win32', windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
    })
    let closeRequested = false
    try {
      return await new Promise<BrowserCookie[]>((resolve, reject) => {
        const writer = child.stdio[3] as Writable | null
        const reader = child.stdio[4] as Readable | null
        let buffered = Buffer.alloc(0)
        let settled = false
        let requestId = 1
        let retryTimer: ReturnType<typeof setTimeout> | undefined
        const attempts = Math.max(1, Math.min(10, this.options.cookieReadAttempts ?? 4))
        const finish = (error?: LoginError, value?: BrowserCookie[]) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          clearTimeout(retryTimer)
          signal.removeEventListener('abort', onAbort)
          child.removeListener('error', onFailure)
          child.removeListener('exit', onFailure)
          child.on('error', () => {})
          reader?.removeListener('data', onData)
          // Keep an error listener until the process is killed; late pipe errors contain no diagnostics.
          writer?.on('error', () => {})
          if (error) reject(error)
          else resolve(value ?? [])
        }
        const onFailure = () => finish(new LoginError('login-failed'))
        const onAbort = () => finish(new LoginError('login-cancelled'))
        const onData = (chunk: Buffer) => {
          if (buffered.length + chunk.length > 4 * 1024 * 1024) { onFailure(); return }
          buffered = Buffer.concat([buffered, chunk])
          let end: number
          while ((end = buffered.indexOf(0)) !== -1) {
            const raw = buffered.subarray(0, end).toString('utf8')
            buffered = buffered.subarray(end + 1)
            let message: { id?: number; error?: unknown; result?: { cookies?: Array<Record<string, unknown>> } }
            try { message = JSON.parse(raw) as typeof message } catch { onFailure(); return }
            if (!message || typeof message !== 'object') { onFailure(); return }
            if (message.id !== requestId) continue
            const cookies = message.result?.cookies
            if (message.error || !Array.isArray(cookies) || cookies.length > 50_000
              || cookies.some(cookie => !cookie || typeof cookie !== 'object' || typeof cookie.domain !== 'string'
                || typeof cookie.name !== 'string' || typeof cookie.value !== 'string')) { onFailure(); return }
            const selected: BrowserCookie[] = filterStorableBrowserCookies(cookies.map(cookie => ({
              domain: cookie.domain as string, name: cookie.name as string, value: cookie.value as string,
              path: typeof cookie.path === 'string' && cookie.path ? cookie.path : '/', httpOnly: cookie.httpOnly === true, secure: cookie.secure === true,
              hostOnly: typeof cookie.domain === 'string' && !cookie.domain.startsWith('.'),
              session: cookie.session === true || !(typeof cookie.expires === 'number' && cookie.expires > 0),
              expirationDate: typeof cookie.expires === 'number' && cookie.expires > 0 ? cookie.expires : undefined,
              ...(cookie.sameSite === 'Strict' ? { sameSite: 'strict' as const }
                : cookie.sameSite === 'Lax' ? { sameSite: 'lax' as const }
                  : cookie.sameSite === 'None' ? { sameSite: 'no_restriction' as const } : {}),
            })), platform)
            if (!hasAuthenticationCookies(selected, platform) && requestId < attempts) {
              // Poll the same profile owner instead of relaunching another reader.
              retryTimer = setTimeout(() => {
                if (settled) return
                requestId++
                writer?.write(`${JSON.stringify({ id: requestId, method: 'Storage.getCookies' })}\0`)
              }, this.options.cookieRetryMs ?? 750)
              continue
            }
            closeRequested = true
            finish(hasAuthenticationCookies(selected, platform) ? undefined : new LoginError('login-incomplete', platform), selected)
            writer?.write(`${JSON.stringify({ id: attempts + 1, method: 'Browser.close' })}\0`)
          }
        }
        const timer = setTimeout(onFailure, this.options.cookieTimeoutMs ?? 20_000)
        signal.addEventListener('abort', onAbort, { once: true })
        child.once('error', onFailure)
        child.once('exit', onFailure)
        if (!writer || !reader) { onFailure(); return }
        reader.on('data', onData)
        reader.once('error', onFailure)
        writer.once('error', onFailure)
        writer.write(`${JSON.stringify({ id: 1, method: 'Storage.getCookies' })}\0`)
      })
    } finally {
      if (closeRequested) await this.allowNormalExit(child)
      await this.killTree(child)
    }
  }

  private prepareFirefoxProfile(profile: string, extraPrefs: readonly string[] = []): void {
    try {
      const root = path.resolve(profile)
      fs.mkdirSync(root, { recursive: true })
      assertRegularPath(root, true)
      const prefs = containedPath(root, path.join(root, 'user.js'))
      if (fs.existsSync(prefs)) assertRegularPath(prefs, false)
      const content = extraPrefs.length ? `${FIREFOX_PREFS}${extraPrefs.join('\n')}\n` : FIREFOX_PREFS
      fs.writeFileSync(prefs, content, { encoding: 'utf8', mode: 0o600 })
      assertRegularPath(prefs, false)
    } catch (error) {
      throw new LoginError('cookie-storage-failed', undefined, error)
    }
  }

  private async readFirefoxCookies(profile: string, platform: LoginPlatform, signal: AbortSignal): Promise<BrowserCookie[]> {
    const attempts = Math.max(1, Math.min(10, this.options.cookieReadAttempts ?? 4))
    const root = path.resolve(profile)
    const databaseFile = containedPath(root, path.join(root, 'cookies.sqlite'))
    const { DatabaseSync } = await import('node:sqlite')
    for (let attempt = 1; attempt <= attempts; attempt++) {
      cancelled(signal)
      let selected: BrowserCookie[] | undefined
      if (fs.existsSync(databaseFile)) {
        let database: InstanceType<typeof DatabaseSync> | undefined
        try {
          const stat = fs.lstatSync(databaseFile)
          if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 256 * 1024 * 1024) throw new LoginError('login-failed')
          database = new DatabaseSync(databaseFile, { readOnly: true })
          database.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=2000')
          const schemaRow = database.prepare('PRAGMA user_version').get()
          const schema = Number(schemaRow?.user_version)
          if (!Number.isInteger(schema) || schema < 0) throw new LoginError('login-failed')
          const statement = database.prepare('SELECT host, name, value, path, expiry, isSecure, isHttpOnly, sameSite, originAttributes FROM moz_cookies LIMIT 50001')
          statement.setReadBigInts(true)
          const rows = statement.all()
          if (rows.length > 50_000) throw new LoginError('login-failed')
          selected = []
          for (const row of rows) {
            if (String(row.originAttributes ?? '')) continue
            const host = String(row.host ?? '')
            const name = String(row.name ?? '')
            const value = String(row.value ?? '')
            if (!host || !name || !value || value.length > 32_768 || /[\x00-\x20\x7f;]/.test(value)
              || !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name)) continue
            const rawExpiry = typeof row.expiry === 'bigint' ? row.expiry : typeof row.expiry === 'number' ? BigInt(Math.trunc(row.expiry)) : 0n
            const seconds = rawExpiry > 0n ? Number(schema >= 16 ? rawExpiry / 1000n : rawExpiry) : 0
            const expirationDate = Number.isSafeInteger(seconds) && seconds > 0 ? seconds : undefined
            const sameSiteNum = Number(row.sameSite)
            const candidate: BrowserCookie = {
              domain: host,
              name,
              value,
              path: String(row.path || '/'),
              httpOnly: Boolean(row.isHttpOnly),
              secure: Boolean(row.isSecure),
              hostOnly: !host.startsWith('.'),
              session: expirationDate === undefined,
              ...(expirationDate !== undefined ? { expirationDate } : {}),
              ...(sameSiteNum === 2 ? { sameSite: 'strict' as const }
                : sameSiteNum === 1 ? { sameSite: 'lax' as const }
                  : sameSiteNum === 0 ? { sameSite: 'no_restriction' as const } : {}),
            }
            if (isStorableBrowserCookie(candidate, platform)) selected.push(candidate)
          }
        } catch (error) {
          if (error instanceof LoginError) throw error
          throw new LoginError('login-failed', platform, error)
        } finally {
          database?.close()
        }
      }
      if (selected && hasAuthenticationCookies(selected, platform)) return selected
      if (attempt < attempts) await delay(this.options.cookieRetryMs ?? 750, signal)
    }
    throw new LoginError('login-incomplete', platform)
  }

  async resolveProxy(platform: LoginPlatform): Promise<LoginBrowserProxy | undefined> {
    if (!this.options.resolveProxy) return undefined
    try {
      return await this.options.resolveProxy(platform)
    } catch {
      return undefined
    }
  }

  async login(executable: string, profile: string, platform: LoginPlatform, signal: AbortSignal, destination?: LoginDestination, browser: LoginBrowserKind = 'chrome'): Promise<BrowserCookie[]> {
    cancelled(signal)
    if ((platform !== 'youtube' && platform !== 'twitch' && platform !== 'douyu' && platform !== 'douyin') || !isLoginDestination(platform, destination)) throw new LoginError('login-failed')
    if (browser !== 'chrome' && browser !== 'edge' && browser !== 'firefox') throw new LoginError('login-failed')
    let proxy: LoginBrowserProxy | undefined
    if (this.options.resolveProxy) {
      try {
        proxy = await this.options.resolveProxy(platform)
      } catch (error) {
        if (error instanceof LoginError) throw error
        // Never attach raw errors that may carry a credentialed proxy URL.
        throw new LoginError('proxy-unsupported', platform)
      }
      cancelled(signal)
    }
    const url = destination === 'yuba' ? 'https://yuba.douyu.com/'
      : destination?.startsWith('room:') ? `https://www.douyu.com/${destination.slice(5)}`
      : destination?.startsWith('fish-act:') ? `https://www.douyu.com/pages/fish-act?rid=${destination.slice(9)}` : LOGIN_PLATFORMS[platform].url
    const chromiumExtraArgs = browser === 'firefox'
      ? []
      : [...(platform === 'youtube' ? [YOUTUBE_CHROMIUM_DISABLE_DBSC_FLAG] : []), ...formatChromiumProxyArgs(proxy)]
    if (browser === 'firefox') this.prepareFirefoxProfile(profile, formatFirefoxProxyPrefs(proxy))
    const args = browser === 'firefox'
      ? ['-profile', profile, '-no-remote', url]
      : [`--user-data-dir=${profile}`, ...CHROME_FLAGS, ...chromiumExtraArgs, '--new-window', url]
    const child = this.spawn(executable, args, {
      shell: false, detached: this.platform !== 'win32', windowsHide: false, stdio: 'ignore',
    })
    try { await this.waitForLoginWindow(child, signal) }
    finally { await this.killTree(child) }
    await delay(this.options.releaseDelayMs ?? 1_500, signal)
    return browser === 'firefox'
      ? await this.readFirefoxCookies(profile, platform, signal)
      : await this.readCookies(executable, profile, platform, signal, chromiumExtraArgs)
  }
}

/** One profile writer per platform; logout and disposal abort and await any browser owner. */
export class LoginManager {
  private readonly store: CookieStore
  private readonly driver: BrowserLoginDriver
  private readonly operations = new Map<LoginPlatform, { controller: AbortController; promise: Promise<LoginResult> }>()
  private readonly loggingOut = new Set<LoginPlatform>()
  private readonly revisions: Record<LoginPlatform, number> = { youtube: 0, twitch: 0, douyu: 0, bilibili: 0, huya: 0, douyin: 0 }
  private disposed = false
  private signingBlocked = false
  private signingProblem: string | undefined
  private readonly identityLookups = new Map<LoginPlatform, Promise<void>>()
  /** Earliest time, in seconds, of the next identity lookup; Infinity once the saved account is settled. */
  private readonly identityRetryAt = new Map<LoginPlatform, number>()
  private youtubeWaitAbort = new AbortController()

  constructor(userDataDirectory: string, private readonly options: LoginManagerOptions = {}) {
    this.store = options.store ?? new CookieStore(userDataDirectory, options)
    this.driver = options.driver ?? new ChromeLoginDriver()
  }

  login(platform: LoginPlatform, destination?: LoginDestination, accountLabel?: string): Promise<LoginResult> {
    if (!isLoginPlatform(platform) || this.disposed) return Promise.reject(new LoginError('login-cancelled'))
    if (!isLoginDestination(platform, destination)) return Promise.reject(new LoginError('login-failed'))
    if (accountLabel !== undefined && (typeof accountLabel !== 'string' || !accountLabel.trim() || accountLabel.length > 40
      || /[\x00-\x1f\x7f]/.test(accountLabel))) return Promise.reject(new LoginError('login-failed'))
    if (this.operations.has(platform) || this.loggingOut.has(platform)) return Promise.reject(new LoginError('login-busy'))
    this.revisions[platform]++
    this.identityRetryAt.delete(platform)
    if (platform === 'youtube') this.options.youtubeRotator?.abortAndReset()
    const revision = this.revisions[platform]
    const controller = new AbortController()
    const promise = (async () => {
      try {
        let signingSnapshot: DouyinSigningSnapshot | null = null
        const signing = this.options.douyinSigning
        let cookies: BrowserCookie[]
        if (platform !== 'youtube' && platform !== 'twitch' && this.options.embeddedDriver) {
          cookies = await this.options.embeddedDriver.login({ platform, signal: controller.signal, destination, accountLabel,
            ...(platform==='douyin' && signing ? {captureDouyinSigning:async (snapshot: DouyinSigningSnapshot) => {
              if (!controller.signal.aborted && revision===this.revisions[platform] && !this.disposed) signingSnapshot=structuredClone(snapshot)
            }} : {}),
            // Explicit reauthentication starts clean. Keep saved cookies intact until a
            // newly verified login succeeds, but never restore stale tickets into its form.
            ...(destination ? { initializeSession: async (target: LoginCookieSession) => {
              cancelled(controller.signal)
              await this.injectCookies(platform, target)
              cancelled(controller.signal)
              if (revision !== this.revisions[platform]) throw new LoginError('login-cancelled')
            } } : {}),
          })
        } else {
          if (platform === 'bilibili' || platform === 'huya' || platform === 'douyin' && !this.options.driver) throw new LoginError('login-failed')
          let browser: SystemLoginBrowser | undefined
          if (this.options.chromeExecutable) {
            browser = { kind: 'chrome', executable: this.options.chromeExecutable }
          } else if (this.options.findBrowser) {
            browser = this.options.findBrowser()
          } else if (this.options.findChrome) {
            const found = this.options.findChrome()
            browser = found ? { kind: 'chrome', executable: found } : undefined
          } else {
            const [preferred, loginProxy] = await Promise.all([
              this.options.detectDefaultBrowser?.().catch(() => undefined) ?? Promise.resolve(undefined),
              this.driver.resolveProxy
                ? Promise.resolve().then(() => this.driver.resolveProxy!(platform)).catch(() => undefined)
                : Promise.resolve(undefined),
            ])
            cancelled(controller.signal)
            if (this.disposed || this.loggingOut.has(platform) || revision !== this.revisions[platform]) throw new LoginError('login-cancelled')
            browser = findSystemBrowser(process.env, process.platform, preferred, loginProxy)
          }
          if (!browser) throw new LoginError('chrome-not-found')
          let profile: string
          try {
            profile = platform === 'youtube' ? this.store.resetProfile('youtube', browser.kind) : this.store.prepareProfile(platform, browser.kind)
          } catch (error) { throw new LoginError('cookie-storage-failed', platform, error) }
          try {
            cookies = browser.kind === 'chrome'
              ? await this.driver.login(browser.executable, profile, platform, controller.signal, destination)
              : await this.driver.login(browser.executable, profile, platform, controller.signal, destination, browser.kind)
          } finally {
            if (platform === 'youtube') this.store.cleanupYoutubeProfile?.(profile)
          }
        }
        cancelled(controller.signal)
        if (this.disposed || this.loggingOut.has(platform) || revision !== this.revisions[platform]) throw new LoginError('login-cancelled')
        if (!hasAuthenticationCookies(cookies, platform, this.options.now?.())) throw new LoginError('login-incomplete', platform)
        // Best effort: the login is already verified, so a missing nickname or avatar never fails it.
        const identity = await this.lookupIdentity(platform, cookies, controller.signal)
        cancelled(controller.signal)
        if (this.disposed || this.loggingOut.has(platform) || revision !== this.revisions[platform]) throw new LoginError('login-cancelled')
        this.identityRetryAt.set(platform, this.isIdentityComplete(platform, identity) ? Infinity : this.seconds() + IDENTITY_RETRY_SECONDS)
        try {
          const result = await this.store.writeAsync(platform, cookies, controller.signal,
            () => !this.disposed && !this.loggingOut.has(platform) && revision === this.revisions[platform], identity, 'official', 'verified')
          if (platform === 'douyin' && signing) {
            const current = () => !this.disposed && !this.loggingOut.has(platform) && revision === this.revisions[platform]
            this.signingBlocked = true
            this.signingProblem = undefined
            let ready = false
            try {
              await signing.clear(controller.signal, current)
              const captured = signingSnapshot as DouyinSigningSnapshot | null
              if (!captured || captured.cookieFingerprint !== douyinBrowserCookieFingerprint(cookies, this.options.now?.())) {
                this.signingProblem = 'douyin-signing-capture-unavailable'
              } else {
                const material = parseDouyinSigningSnapshot(captured)
                await signing.save(material, controller.signal, current)
                cancelled(controller.signal)
                if (!current()) throw new LoginError('login-cancelled')
                this.signingBlocked = false; this.signingProblem = undefined; ready = true
              }
            } catch (error) {
              if (controller.signal.aborted || !current()) throw new LoginError('login-cancelled')
              const code = typeof (error as { code?: unknown })?.code === 'string' ? (error as { code: string }).code : ''
              this.signingProblem = /^douyin-(?:signing|ticket)-[a-z-]{1,60}$/.test(code) ? code : 'douyin-signing-store-failed'
            } finally { signingSnapshot = null }
            this.revisions[platform]++
            return { ...result, signingReady: ready, ...(this.signingProblem ? { signingProblem: this.signingProblem } : {}) }
          }
          this.revisions[platform]++
          if (platform === 'youtube') {
            this.cancelYoutubeCookieWaiters()
            this.options.youtubeRotator?.resetState(true)
          }
          return result
        } catch (error) { throw new LoginError('cookie-storage-failed', platform, error) }
      } catch (error) {
        if (controller.signal.aborted) throw new LoginError('login-cancelled')
        if (platform === 'douyin') throw new LoginError(error instanceof LoginError ? error.code : 'login-failed', platform, error)
        throw error instanceof LoginError ? error : new LoginError('login-failed', platform, error)
      } finally {
        this.operations.delete(platform)
      }
    })()
    this.operations.set(platform, { controller, promise })
    // Prevent a synchronous preparation failure from leaving a stale operation.
    void promise.catch(() => {}).finally(() => { if (this.operations.get(platform)?.promise === promise) this.operations.delete(platform) })
    return promise
  }

  async loginStatus(): Promise<LoginStatus> {
    await this.backfillIdentities()
    try {
      const status = await this.store.status()
      // Legacy YouTube files predate Fy1Sync-Login-Source: only browser imports recorded an account header.
      if (status.youtube.loggedIn && !status.youtube.loginSource) {
        status.youtube = { ...status.youtube, loginSource: status.youtube.nickname ? 'browser-import' : 'official' }
      }
      return status
    } catch (error) { throw new LoginError('cookie-storage-failed', undefined, error) }
  }

  private seconds(): number { return this.options.now?.() ?? Date.now() / 1000 }

  private isIdentityComplete(platform: LoginPlatform, identity?: BrowserAccountIdentity): boolean {
    if (!identity) return false
    return platform === 'huya' ? Boolean(identity.avatar && identity.nicknameVerified === true) : Boolean(identity.avatar)
  }

  private async lookupIdentity(platform: LoginPlatform, cookies: BrowserCookie[], signal?: AbortSignal): Promise<BrowserAccountIdentity | undefined> {
    const identify = this.options.identify
    if (!identify || !IDENTIFIED_PLATFORMS.includes(platform)) return undefined
    const timeout = AbortSignal.timeout(IDENTITY_TIMEOUT_MS)
    try { return validAccountIdentity(await identify(platform, structuredClone(cookies), signal ? AbortSignal.any([signal, timeout]) : timeout)) }
    catch { return undefined }
  }

  /** Logins saved before identities were recorded get theirs on a later status read. */
  private async backfillIdentities(): Promise<void> {
    if (!this.options.identify || this.disposed) return
    await Promise.all(IDENTIFIED_PLATFORMS.map(platform => this.backfillIdentity(platform)))
  }

  private backfillIdentity(platform: LoginPlatform): Promise<void> {
    const pending = this.identityLookups.get(platform)
    if (pending) return pending
    const started = this.seconds()
    if (this.loginInProgress(platform) || (this.identityRetryAt.get(platform) ?? 0) > started) return Promise.resolve()
    const revision = this.revisions[platform]
    const current = () => !this.disposed && !this.loginInProgress(platform) && revision === this.revisions[platform]
    const work = (async () => {
      let failed = false
      let settledNull = false
      let settled = false
      let stale = false
      try {
        const result = await this.store.attachIdentityDetailed(platform, async cookies => {
          try {
            const raw = await this.options.identify!(platform, cookies, AbortSignal.timeout(IDENTITY_TIMEOUT_MS))
            if (raw === null) { settledNull = true; return undefined }
            return validAccountIdentity(raw)
          } catch {
            failed = true
            return undefined
          }
        }, current)
        settled = result.settled
        stale = result.stale === true
      } catch { failed = true }
      // Stop retrying only when persisted identity is settled (complete for Huya, written/no-auth/settled-null for others) with no error or race.
      if (current()) this.identityRetryAt.set(platform, !failed && !stale && (settled || settledNull) ? Infinity : started + IDENTITY_RETRY_SECONDS)
    })().finally(() => { this.identityLookups.delete(platform) })
    this.identityLookups.set(platform, work)
    return work
  }

  /** Only a main-owned, online-verified import reaches this writer; it shares login/logout ownership. */
  importCookies(platform: LoginPlatform, cookies: BrowserCookie[], identity: BrowserAccountIdentity,
    signal?: AbortSignal, douyinSigning?: DouyinSigningSnapshot | null,
    cookieScope: CookieScopeProvenance = 'unverified', youtubeKeepalive = false): Promise<LoginResult> {
    if (!isLoginPlatform(platform) || this.disposed || signal?.aborted) return Promise.reject(new LoginError('login-cancelled'))
    if (this.loginInProgress(platform)) return Promise.reject(new LoginError('login-busy'))
    if (!hasAuthenticationCookies(cookies, platform, this.options.now?.())) return Promise.reject(new LoginError('login-incomplete'))
    const safeIdentity = validAccountIdentity(identity)
    if (!safeIdentity) return Promise.reject(new LoginError('cookie-storage-failed', platform))
    this.identityRetryAt.set(platform, this.isIdentityComplete(platform, safeIdentity) ? Infinity : this.seconds() + IDENTITY_RETRY_SECONDS)
    const revision = ++this.revisions[platform]
    const persistKeepalive = platform === 'youtube' && youtubeKeepalive === true ? true : undefined
    if (platform === 'youtube') this.options.youtubeRotator?.abortAndReset()
    const controller = new AbortController()
    const abort = () => controller.abort()
    signal?.addEventListener('abort', abort, { once: true })
    const current = () => !this.disposed && !this.loggingOut.has(platform) && revision === this.revisions[platform]
    const promise = (async () => {
      try {
        const result = await this.store.writeAsync(platform, cookies, controller.signal, current, safeIdentity, 'browser-import', cookieScope, persistKeepalive)
        if (platform === 'douyin' && this.options.douyinSigning) {
          this.signingBlocked = true
          this.signingProblem = undefined
          let cleared = true
          try { await this.options.douyinSigning.clear(controller.signal, current) }
          catch { cleared = false; this.signingProblem = 'douyin-signing-store-failed' }
          if (cleared && douyinSigning) {
            try {
              if (!safeIdentity.uid || douyinSigning.accountUid !== safeIdentity.uid
                || douyinSigning.cookieFingerprint !== douyinBrowserCookieFingerprint(cookies, this.options.now?.())) {
                this.signingProblem = 'douyin-signing-material-missing'
              } else {
                const material = parseDouyinSigningSnapshot(douyinSigning)
                await this.options.douyinSigning.save(material, controller.signal, current)
                if (controller.signal.aborted || !current()) throw new LoginError('login-cancelled')
                this.signingBlocked = false
                this.signingProblem = undefined
                this.revisions[platform]++
                return { ...result, signingReady: true }
              }
            } catch (error) {
              if (controller.signal.aborted || !current()) throw new LoginError('login-cancelled')
              const code = typeof (error as { code?: unknown })?.code === 'string' ? (error as { code: string }).code : ''
              this.signingProblem = /^douyin-(?:signing|ticket)-[a-z-]{1,60}$/.test(code) ? code : 'douyin-signing-store-failed'
            }
          } else if (cleared) {
            this.signingProblem = 'douyin-signing-material-missing'
          }
          this.revisions[platform]++
          return { ...result, signingReady: false, ...(this.signingProblem ? { signingProblem: this.signingProblem } : {}) }
        }
        if (platform === 'youtube') {
          this.cancelYoutubeCookieWaiters()
          if (persistKeepalive) this.options.youtubeRotator?.resetState(true)
          else this.options.youtubeRotator?.abortAndReset()
        }
        return result
      } catch (error) {
        throw new LoginError(controller.signal.aborted || !current() ? 'login-cancelled' : 'cookie-storage-failed', platform, error)
      } finally {
        signal?.removeEventListener('abort', abort)
        this.operations.delete(platform)
      }
    })()
    this.operations.set(platform, { controller, promise })
    void promise.catch(() => {}).finally(() => { if (this.operations.get(platform)?.promise === promise) this.operations.delete(platform) })
    return promise
  }

  savedUserId(platform: CookieHeaderPlatform): Promise<string | undefined> { return this.store.savedUserId(platform) }

  credentialRevision(platform: LoginPlatform): number { return this.store.credentialRevision(platform) }

  async readHuyaSendCredentials(): Promise<import('./cookies').HuyaSendCredentialSnapshot> {
    if (this.disposed || this.loggingOut.has('huya')) {
      return {
        checkLoginHeader: '',
        sendHeader: '',
        hasCheckAuth: false,
        hasSendAuth: false,
        scopeTrusted: false,
        cookieUid: null,
        expiresAtMs: null,
        credentialRevision: this.store.credentialRevision('huya'),
        fileRevision: -1,
      }
    }
    const revision = this.revisions.huya
    const current = () => !this.disposed && !this.loggingOut.has('huya') && revision === this.revisions.huya
    try {
      const snapshot = await this.store.readHuyaSendCredentials()
      if (!current()) {
        return {
          checkLoginHeader: '',
          sendHeader: '',
          hasCheckAuth: false,
          hasSendAuth: false,
          scopeTrusted: false,
          cookieUid: null,
          expiresAtMs: null,
          credentialRevision: this.store.credentialRevision('huya'),
          fileRevision: -1,
        }
      }
      return snapshot
    } catch (error) {
      if (!current()) {
        return {
          checkLoginHeader: '',
          sendHeader: '',
          hasCheckAuth: false,
          hasSendAuth: false,
          scopeTrusted: false,
          cookieUid: null,
          expiresAtMs: null,
          credentialRevision: this.store.credentialRevision('huya'),
          fileRevision: -1,
        }
      }
      throw new LoginError('cookie-storage-failed', 'huya', error)
    }
  }

  async updateVerifiedHuyaNickname(uid: string, nickname: string, expectedCredentialRevision: number): Promise<boolean> {
    if (this.disposed || this.loginInProgress('huya')) return false
    const revision = this.revisions.huya
    const current = () => !this.disposed && !this.loginInProgress('huya') && revision === this.revisions.huya
    try {
      return await this.store.updateVerifiedHuyaNickname(uid, nickname, expectedCredentialRevision, current)
    } catch {
      return false
    }
  }

  loginInProgress(platform: LoginPlatform): boolean { return this.operations.has(platform) || this.loggingOut.has(platform) }

  /** Private lookup, always bound to current authentication; no secrets are exposed through loginStatus. */
  async douyinSigningMaterial(header: string, signal?: AbortSignal, accountUid?: string): Promise<DouyinSigningMaterial|null> {
    if (this.disposed || this.loginInProgress('douyin') || !this.options.douyinSigning) return null
    if (this.signingBlocked) {
      if (this.signingProblem && this.signingProblem!=='douyin-signing-material-missing') {
        throw Object.assign(new Error('暂时不能发送抖音弹幕'),{code:this.signingProblem})
      }
      return null
    }
    const revision=this.revisions.douyin
    const current=()=>!this.disposed && !this.loginInProgress('douyin') && revision===this.revisions.douyin
    const lookup: DouyinSigningLookup={cookieFingerprint:douyinCookieFingerprint(header),...(accountUid ? {accountUid} : {})}
    return this.options.douyinSigning.load(lookup,signal,current)
  }

  async cookieHeader(platform: CookieHeaderPlatform, requestUrl?: string): Promise<string> {
    if (this.disposed || this.loggingOut.has(platform)) return ''
    const revision = this.revisions[platform]
    const current = () => !this.disposed && !this.loggingOut.has(platform) && revision === this.revisions[platform]
    try {
      const header = await this.store.cookieHeader(platform, requestUrl)
      return current() ? header : ''
    } catch (error) {
      if (!current()) return ''
      throw new LoginError('cookie-storage-failed', platform, error)
    }
  }

  async twitchAuthorization(requestUrl?: string): Promise<string> {
    if (this.disposed || this.loggingOut.has('twitch')) return ''
    const revision = this.revisions.twitch
    const current = () => !this.disposed && !this.loggingOut.has('twitch') && revision === this.revisions.twitch
    try {
      const header = await this.store.twitchAuthorization(requestUrl)
      return current() ? header : ''
    } catch (error) {
      if (!current()) return ''
      throw new LoginError('cookie-storage-failed', 'twitch', error)
    }
  }

  private cancelYoutubeCookieWaiters(reset = true): void {
    this.youtubeWaitAbort.abort()
    if (reset) this.youtubeWaitAbort = new AbortController()
  }

  async rotateYoutubeCookiesInBackground(rotate: YoutubeCookieRotationHook): Promise<'rotated' | 'unchanged' | 'skipped'> {
    if (this.disposed || this.loginInProgress('youtube')) return 'skipped'
    const revision = this.revisions.youtube
    const lifecycleSignal = this.youtubeWaitAbort.signal
    const current = () => !this.disposed && !this.loginInProgress('youtube') && revision === this.revisions.youtube
    return await this.store.rotateYoutubeCookies(
      async context => {
        if (!current()) return null
        return await rotate(context)
      },
      { skipIfBusy: true, current, signal: lifecycleSignal },
    )
  }

  async withTemporaryCookies<T>(platform: 'youtube', callback: (file?: string, controls?: TemporaryCookieControls) => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (this.disposed || this.loggingOut.has(platform)) throw new LoginError('login-cancelled')
    const revision = this.revisions[platform]
    const lifecycleSignal = this.youtubeWaitAbort.signal
    const current = () => !this.disposed && !this.loggingOut.has(platform) && revision === this.revisions[platform]
    const queueSignal = signal ? AbortSignal.any([signal, lifecycleSignal]) : lifecycleSignal
    const beforeMaterialize: YoutubeCookieRotationHook | undefined = this.options.youtubeRotator
      ? async context => {
          if (!current()) return null
          return await this.options.youtubeRotator!.ensureFreshForExtraction(context)
        }
      : undefined
    try {
      return await this.store.withTemporaryCookies(platform, async (file, controls) => {
        if (!current()) throw new LoginError('login-cancelled')
        return callback(file, controls ? { ...controls, signal: lifecycleSignal } : undefined)
      }, current, queueSignal, beforeMaterialize)
    } catch (error) {
      if (!current()) throw new LoginError('login-cancelled')
      throw error
    }
  }

  /** Session cookies stay entirely in main and are invalidated by login changes. */
  async injectYoutubeCookies(target: YoutubeCookieSession): Promise<void> {
    return this.injectCookies('youtube', target)
  }

  async injectCookies(platform: LoginPlatform, target: LoginCookieSession): Promise<void> {
    if (!isLoginPlatform(platform)) throw new LoginError('login-cancelled')
    const revision = this.revisions[platform]
    const current = () => !this.disposed && !this.loggingOut.has(platform) && revision === this.revisions[platform]
    if (!current()) throw new LoginError('login-cancelled')
    try {
      await this.store.injectCookies(platform, target, current)
      if (!current()) throw new LoginError('login-cancelled')
    } catch { throw new LoginError(current() ? 'login-incomplete' : 'login-cancelled') }
  }

  async logout(platform: LoginPlatform): Promise<void> {
    if (!isLoginPlatform(platform)) throw new LoginError('login-cancelled')
    this.revisions[platform]++
    this.identityRetryAt.delete(platform)
    this.loggingOut.add(platform)
    if (platform === 'youtube') {
      this.cancelYoutubeCookieWaiters()
      this.options.youtubeRotator?.abortAndReset()
    }
    try {
      const operation = this.operations.get(platform)
      operation?.controller.abort()
      await operation?.promise.catch(() => {})
      let signingError: unknown
      if (platform==='douyin' && this.options.douyinSigning) {
        this.signingBlocked=true; this.signingProblem=undefined
        try { await this.options.douyinSigning.clear() } catch (error) { signingError=error }
      }
      try { this.store.logout(platform) } catch (error) { throw new LoginError('cookie-storage-failed', platform, error) }
      if (signingError) throw new LoginError('cookie-storage-failed',platform,signingError)
    } finally { this.loggingOut.delete(platform) }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.cancelYoutubeCookieWaiters(false)
    for (const platform of Object.keys(LOGIN_PLATFORMS) as LoginPlatform[]) this.revisions[platform]++
    const operations = [...this.operations.values()]
    for (const operation of operations) operation.controller.abort()
    await Promise.allSettled(operations.map(operation => operation.promise))
    this.options.youtubeRotator?.dispose()
    this.options.douyinSigning?.dispose()
  }
}
