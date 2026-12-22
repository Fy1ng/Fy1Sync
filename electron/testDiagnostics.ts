import fs from 'node:fs'
import path from 'node:path'
import type { Event as ElectronEvent, WebContents, WebContentsConsoleMessageEventParams } from 'electron'
import { errorDetails, redactErrorText } from '../src/core/errorDetails'

const DEFAULT_MAX_BYTES = 512 * 1024
const MAX_LINE_LENGTH = 4096

export interface TestDiagnosticsOptions {
  readonly enabled: boolean
  readonly now?: () => number
  readonly maxBytes?: number
}

export interface TestDiagnosticsLogger {
  readonly enabled: boolean
  readonly logDir: string
  readonly logFilePath: string
  record(category: string, fields?: Record<string, unknown>): void
}

export const NOOP_TEST_DIAGNOSTICS: TestDiagnosticsLogger = {
  enabled: false,
  logDir: '',
  logFilePath: '',
  record() {},
}

/**
 * Resolves whether sanitized runtime test diagnostics should be active:
 * - Formal packaged builds (`isPackaged === true`) are ALWAYS disabled (fail-closed).
 * - Explicit `STREAM_SYNC_TEST_DIAG=0|false` disables; `1|true` enables in non-packaged builds.
 * - By default, automatically enabled for manual desktop test instances (`windowTitleTag` set
 *   outside automated E2E runs) so live-account issues have immediate sanitized logs without a restart.
 */
export function resolveTestDiagnosticsEnabled(
  env: NodeJS.ProcessEnv = process.env,
  isPackaged = false,
  windowTitleTag?: string,
): boolean {
  if (isPackaged) return false
  const explicit = env.STREAM_SYNC_TEST_DIAG?.trim().toLowerCase()
  if (explicit === '0' || explicit === 'false') return false
  if (explicit === '1' || explicit === 'true') return true
  const isE2e = env.STREAM_SYNC_E2E === '1' || env.STREAM_SYNC_OFFLINE_E2E === '1'
  return !isE2e && Boolean(windowTitleTag && windowTitleTag.trim())
}

/** Reduces a URL to `origin + pathname` (removing credentials, query strings, and fragments). */
export function sanitizeDiagnosticUrl(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (/^(?:data|blob):/i.test(trimmed)) return '[omitted]'
  try {
    const parsed = new URL(trimmed)
    const authority = parsed.host ? `${parsed.protocol}//${parsed.host}` : parsed.protocol
    return `${authority}${parsed.pathname}`.slice(0, 240)
  } catch {
    return redactErrorText(trimmed).split(/[?#]/)[0]?.slice(0, 240) ?? '[invalid URL]'
  }
}

/** Extracts only the lowercase hostname from a URL string for non-secret proxy diagnostics. */
export function extractDiagnosticHost(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null
  try {
    return new URL(raw.trim()).hostname.toLowerCase().slice(0, 128) || null
  } catch {
    return null
  }
}

function ensureRegularDir(target: string): boolean {
  try {
    if (!fs.existsSync(target)) fs.mkdirSync(target, { recursive: true, mode: 0o700 })
    const stat = fs.lstatSync(target)
    return stat.isDirectory() && !stat.isSymbolicLink()
  } catch {
    return false
  }
}

function isSafeLogTarget(file: string): boolean {
  try {
    if (!fs.existsSync(file)) return true
    const stat = fs.lstatSync(file)
    return stat.isFile() && !stat.isSymbolicLink() && stat.nlink <= 1
  } catch {
    return false
  }
}

function formatJsonLine(timestamp: number, category: string, fields?: Record<string, unknown>): string {
  const iso = Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : new Date().toISOString()
  const cleanCategory = redactErrorText(category).replace(/[\r\n]+/g, ' ').trim().slice(0, 64) || 'event'
  const payload: Record<string, unknown> = { ts: iso, category: cleanCategory }
  if (fields && Object.keys(fields).length > 0) {
    try {
      const sanitized = errorDetails(fields)
      for (const [key, value] of Object.entries(sanitized)) {
        if (key === 'ts' || key === 'category') continue
        payload[key] = value
      }
    } catch {
      payload.detail = '[unavailable]'
    }
  }
  let serialized: string
  try {
    serialized = JSON.stringify(payload)
  } catch {
    serialized = JSON.stringify({ ts: iso, category: cleanCategory, detail: '[unavailable]' })
  }
  if (serialized.length > MAX_LINE_LENGTH) {
    serialized = JSON.stringify({
      ts: iso,
      category: cleanCategory,
      truncated: true,
      preview: serialized.slice(0, MAX_LINE_LENGTH - 128),
    })
  }
  return `${serialized}\n`
}

/**
 * Bounded, strictly redacted JSONL diagnostic logger written to `<userDataDir>/logs/test-diag.jsonl`.
 * Mirrors `crashLogger.ts` filesystem safety (0700/0600, symlink/hardlink guards, 512 KB rotation).
 * Never throws or interrupts runtime behavior.
 */
export function createTestDiagnosticsLogger(userDataDir: string, options: TestDiagnosticsOptions): TestDiagnosticsLogger {
  if (!options.enabled) return NOOP_TEST_DIAGNOSTICS
  const root = path.resolve(userDataDir)
  const logDir = path.join(root, 'logs')
  const logFilePath = path.join(logDir, 'test-diag.jsonl')
  const previousLogPath = path.join(logDir, 'test-diag.prev.jsonl')
  const now = options.now ?? Date.now
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES

  const record = (category: string, fields?: Record<string, unknown>): void => {
    try {
      if (!ensureRegularDir(root) || !ensureRegularDir(logDir)) return
      if (!isSafeLogTarget(logFilePath) || !isSafeLogTarget(previousLogPath)) return
      const line = formatJsonLine(now(), category, fields)
      const lineBytes = Buffer.byteLength(line, 'utf8')
      if (fs.existsSync(logFilePath)) {
        const stat = fs.lstatSync(logFilePath)
        if (stat.size + lineBytes > maxBytes) {
          try { fs.rmSync(previousLogPath, { force: true }) } catch { /* Best-effort rotation. */ }
          try { fs.renameSync(logFilePath, previousLogPath) } catch { /* Keep writing if busy. */ }
        }
      }
      const fd = fs.openSync(logFilePath, 'a', 0o600)
      try {
        const stat = fs.fstatSync(fd)
        if (stat.isFile()) {
          fs.writeFileSync(fd, line, 'utf8')
        }
      } finally {
        fs.closeSync(fd)
      }
    } catch {
      // Diagnostic writes must never interfere with app execution.
    }
  }

  return {
    enabled: true,
    logDir,
    logFilePath,
    record,
  }
}

export interface DiagnosticWebContentsLike {
  on(event: 'console-message', listener: (details: ElectronEvent<WebContentsConsoleMessageEventParams>) => void): unknown
  on(event: 'did-fail-load', listener: (_event: unknown, errorCode: number, errorDescription: string, validatedURL: string, isMainFrame: boolean) => void): unknown
  on(event: 'render-process-gone', listener: (_event: unknown, details: { reason: string; exitCode: number }) => void): unknown
}

/** Attaches lightweight, strictly sanitized renderer warning/error/load-failure capture when enabled. */
export function attachWebContentsDiagnostics(
  logger: TestDiagnosticsLogger,
  contents: Pick<WebContents, 'on'> | DiagnosticWebContentsLike,
  role: string,
): void {
  if (!logger.enabled) return
  const target = contents as DiagnosticWebContentsLike
  target.on('console-message', (details) => {
    const level = details?.level
    const message = typeof details?.message === 'string' ? details.message : ''
    const isCsp = /Content Security Policy/i.test(message)
    if (level !== 'warning' && level !== 'error' && !isCsp) return
    logger.record('renderer-console', {
      role,
      level: level ?? 'info',
      line: typeof details?.lineNumber === 'number' ? details.lineNumber : 0,
      source: sanitizeDiagnosticUrl(details?.sourceId),
      message: message.slice(0, 600),
    })
  })
  target.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (errorCode === -3) return // Benign ERR_ABORTED navigation cancellation.
    logger.record('renderer-load-failed', {
      role,
      errorCode,
      errorDescription: String(errorDescription ?? '').slice(0, 240),
      url: sanitizeDiagnosticUrl(validatedURL),
      isMainFrame: Boolean(isMainFrame),
    })
  })
  target.on('render-process-gone', (_event, details) => {
    logger.record('renderer-gone', {
      role,
      reason: String(details?.reason ?? 'unknown'),
      exitCode: typeof details?.exitCode === 'number' ? details.exitCode : null,
    })
  })
}
