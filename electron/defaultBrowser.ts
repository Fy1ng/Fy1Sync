import { execFile } from 'node:child_process'
import path from 'node:path'
import type { ImportBrowser } from './browserImportContracts'
import type { LoginBrowserKind } from './cookies'

const WIN_HTTPS_ASSOCIATION_BASE = 'HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https'
const MAX_OUTPUT_BYTES = 16 * 1024
const DEFAULT_TIMEOUT_MS = 2_000

export interface DefaultBrowserRegistryOptions {
  windowsHide: true
  timeout: number
  maxBuffer: number
  encoding: 'utf8'
}

export type DefaultBrowserRegistryRunner = (
  file: string,
  args: readonly string[],
  options: DefaultBrowserRegistryOptions,
) => Promise<{ stdout: string }>

export interface ProtocolApplicationInfo {
  name?: string
  path?: string
}

export interface DefaultBrowserOptions {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
  runRegistry?: DefaultBrowserRegistryRunner
  getApplicationInfoForProtocol?: (url: string) => Promise<ProtocolApplicationInfo | null | undefined>
  getApplicationNameForProtocol?: (url: string) => string
}

const defaultRegistryRunner: DefaultBrowserRegistryRunner = (file, args, options) => new Promise((resolve, reject) => {
  execFile(file, args, options, (error, stdout) => (error ? reject(error) : resolve({ stdout })))
})

/** Extract only the executable/bundle/desktop basename from a full OS path, never retaining paths. */
function normalizedToken(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  const slashNormalized = trimmed.replaceAll('\\', '/')
  const segments = slashNormalized.split('/').filter(Boolean)
  const leaf = segments[segments.length - 1] ?? trimmed
  // On macOS, `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome` or `/Applications/Google Chrome.app`
  // names the real bundle; ignore arbitrary `.app` parent directories on other platforms (e.g. `C:\Users\Chrome.app\Tools\x.exe`).
  const bundleMatch = /(?:^|\/)([^/]+\.app)(?:\/Contents\/.*)?$/i.exec(slashNormalized)
  const appSegment = bundleMatch?.[1]
  const combined = appSegment && appSegment.toLowerCase() !== leaf.toLowerCase()
    ? `${leaf} ${appSegment}`
    : leaf
  return combined.toLowerCase()
}

/** Map a Windows ProgId, executable basename, app display name, or Linux .desktop ID to a known browser kind. */
export function classifyBrowserIdentifier(raw: string | undefined): ImportBrowser | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 512) return undefined
  // Inspect only the executable/bundle/ProgId leaf so parent path segments (e.g. Windows usernames) never misclassify.
  const token = normalizedToken(trimmed)
  if (!token) return undefined

  // Check specific Chromium derivatives before generic Chrome/Chromium matches.
  if (/\bmsedge(?:htm|bhtm|dhtm|sxs|beta|dev|canary)?\b|\bmicrosoft[ -]?edge\b|\bmsedge\.exe\b/.test(token)
    || /^msedge(?:[a-z0-9._-]+)?$/i.test(token)) {
    return 'edge'
  }
  if (/\bbrave(?:html|bhtml|shtml|beta|nightly)?\b|\bbrave[ -]?browser\b|\bbrave\.exe\b/.test(token)
    || /^brave(?:[a-z0-9._-]+)?$/i.test(token)) {
    return 'brave'
  }
  if (/\bvivaldi(?:htm|html)?\b|\bvivaldi\.exe\b/.test(token) || /^vivaldi(?:[a-z0-9._-]+)?$/i.test(token)) {
    return 'vivaldi'
  }
  if (/\bopera(?:stable|gxstable|gx|next|beta|developer)?\b|\bopera\.exe\b/.test(token)
    || /^opera(?:[a-z0-9._-]+)?$/i.test(token)) {
    return 'opera'
  }
  if (/\bfirefox(?:url|html)?\b|\bmozilla[ -]?firefox\b|\bfirefox\.exe\b/.test(token)
    || /^firefox(?:url|html)?(?:-[a-z0-9._-]+)?$/i.test(token)) {
    return 'firefox'
  }
  if (/\bchrome(?:html|bhtml|dhtml|sshtm)?\b|\bgoogle[ -]?chrome\b|\bchrome\.exe\b/.test(token)
    || /^chrome(?:[a-z0-9._-]+)?$/i.test(token)) {
    return 'chrome'
  }
  if (/\bchromium(?:htm|html)?\b|\bchromium\.exe\b/.test(token) || /^chromium(?:[a-z0-9._-]+)?$/i.test(token)) {
    return 'chromium'
  }
  return undefined
}

export function toLoginBrowserKind(browser: ImportBrowser | undefined): LoginBrowserKind | undefined {
  return browser === 'chrome' || browser === 'edge' || browser === 'firefox' ? browser : undefined
}

export function parseWindowsProgId(stdout: string): string | undefined {
  const match = /^\s*ProgId\s+REG_(?:EXPAND_)?SZ\s+(\S[^\r\n]*)$/im.exec(stdout)
  return match?.[1]?.trim() || undefined
}

async function queryWindowsDefaultBrowser(
  runRegistry: DefaultBrowserRegistryRunner,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<{ found: true; browser: ImportBrowser | undefined } | { found: false }> {
  const executable = path.win32.join(env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe')
  const options: DefaultBrowserRegistryOptions = {
    windowsHide: true,
    timeout: timeoutMs,
    maxBuffer: MAX_OUTPUT_BYTES,
    encoding: 'utf8',
  }
  // Win11 24H2/25H2 stores the active choice under UserChoiceLatest\ProgId while legacy UserChoice may be stale.
  const keys = [
    `${WIN_HTTPS_ASSOCIATION_BASE}\\UserChoiceLatest\\ProgId`,
    `${WIN_HTTPS_ASSOCIATION_BASE}\\UserChoice`,
  ]
  for (const key of keys) {
    try {
      const { stdout } = await runRegistry(executable, ['query', key, '/v', 'ProgId'], options)
      const progId = parseWindowsProgId(stdout)
      if (progId) {
        return { found: true, browser: classifyBrowserIdentifier(progId) }
      }
    } catch {
      /* Missing key or restricted registry access falls through to the next source. */
    }
  }
  return { found: false }
}

async function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race<T | undefined>([
      work.catch(() => undefined),
      new Promise<undefined>(resolve => {
        timer = setTimeout(() => resolve(undefined), timeoutMs)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** Best-effort detection of the OS default HTTPS browser. Never throws or leaks local paths. */
export async function detectDefaultBrowser(options: DefaultBrowserOptions = {}): Promise<ImportBrowser | undefined> {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const timeoutMs = Math.max(200, Math.min(5_000, options.timeoutMs ?? DEFAULT_TIMEOUT_MS))

  if (platform === 'win32') {
    const fromRegistry = await queryWindowsDefaultBrowser(options.runRegistry ?? defaultRegistryRunner, env, timeoutMs)
    if (fromRegistry.found) return fromRegistry.browser
  }

  if (options.getApplicationInfoForProtocol) {
    const info = await withTimeout(Promise.resolve().then(() => options.getApplicationInfoForProtocol!('https://')), timeoutMs)
    const fromInfo = classifyBrowserIdentifier(info?.path) ?? classifyBrowserIdentifier(info?.name)
    if (fromInfo) return fromInfo
  }

  if (options.getApplicationNameForProtocol) {
    try {
      const fromName = classifyBrowserIdentifier(options.getApplicationNameForProtocol('https://'))
      if (fromName) return fromName
    } catch { /* Ignore protocol lookup failures. */ }
  }

  return undefined
}
