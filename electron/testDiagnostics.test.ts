import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it } from 'vitest'
import {
  attachWebContentsDiagnostics,
  createTestDiagnosticsLogger,
  extractDiagnosticHost,
  resolveTestDiagnosticsEnabled,
  sanitizeDiagnosticUrl,
  type DiagnosticWebContentsLike,
} from './testDiagnostics'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fy1sync-test-diag-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('resolveTestDiagnosticsEnabled', () => {
  it('always stays disabled for packaged builds regardless of env flags or window tags', () => {
    expect(resolveTestDiagnosticsEnabled({ STREAM_SYNC_TEST_DIAG: '1' }, true, '测试 · 礼物')).toBe(false)
    expect(resolveTestDiagnosticsEnabled({}, true, '测试 · 礼物')).toBe(false)
  })

  it('auto-enables for tagged non-packaged test instances outside E2E and respects explicit overrides', () => {
    expect(resolveTestDiagnosticsEnabled({}, false, '测试 · 原生礼物面板')).toBe(true)
    expect(resolveTestDiagnosticsEnabled({}, false, undefined)).toBe(false)
    expect(resolveTestDiagnosticsEnabled({ STREAM_SYNC_E2E: '1' }, false, '测试 · 原生礼物面板')).toBe(false)
    expect(resolveTestDiagnosticsEnabled({ STREAM_SYNC_OFFLINE_E2E: '1' }, false, '测试 · 原生礼物面板')).toBe(false)
    expect(resolveTestDiagnosticsEnabled({ STREAM_SYNC_TEST_DIAG: '0' }, false, '测试 · 原生礼物面板')).toBe(false)
    expect(resolveTestDiagnosticsEnabled({ STREAM_SYNC_TEST_DIAG: 'false' }, false, '测试 · 原生礼物面板')).toBe(false)
    expect(resolveTestDiagnosticsEnabled({ STREAM_SYNC_TEST_DIAG: '1' }, false, undefined)).toBe(true)
    expect(resolveTestDiagnosticsEnabled({ STREAM_SYNC_E2E: '1', STREAM_SYNC_TEST_DIAG: '1' }, false, '测试')).toBe(true)
  })
})

describe('URL & host sanitization helpers', () => {
  it('strips credentials, query params, fragments, and omits data/blob URLs', () => {
    expect(sanitizeDiagnosticUrl('https://user:pass@www.douyu.com/japi/prop?acf_auth=SECRET&rid=6657#frag'))
      .toBe('https://www.douyu.com/japi/prop')
    expect(sanitizeDiagnosticUrl('data:image/png;base64,AAAA')).toBe('[omitted]')
    expect(sanitizeDiagnosticUrl('blob:app://app/1234')).toBe('[omitted]')
    expect(extractDiagnosticHost('https://GFS-OP.douyucdn.cn/dygift/a.png?token=xyz')).toBe('gfs-op.douyucdn.cn')
    expect(extractDiagnosticHost('not a url')).toBeNull()
  })
})

describe('createTestDiagnosticsLogger', () => {
  it('is a complete no-op without touching disk when disabled', () => {
    const dir = makeTempDir()
    const logger = createTestDiagnosticsLogger(dir, { enabled: false })
    expect(logger.enabled).toBe(false)
    logger.record('session-start', { tag: 'test' })
    expect(fs.existsSync(path.join(dir, 'logs'))).toBe(false)
  })

  it('writes valid JSONL with strict secret/token/cookie/user-path redaction and rotates past maxBytes', () => {
    const dir = makeTempDir()
    let clock = 1_800_000_000_000
    const logger = createTestDiagnosticsLogger(dir, { enabled: true, now: () => clock++, maxBytes: 360 })

    logger.record('plugin-rpc-error', {
      pluginId: 'fy1.douyu-ex-pilot',
      method: 'getInventory',
      cookie: 'acf_uid=999; acf_auth=TOP_SECRET_AUTH',
      token: 'SHOULD_NOT_APPEAR',
      message: 'Failed at https://www.douyu.com/japi/test?acf_auth=QUERY_SECRET&uid=123 in C:\\Users\\Alice\\file.ts Bearer MY_JWT_TOKEN',
    })

    const raw = fs.readFileSync(logger.logFilePath, 'utf8').trim()
    expect(raw).not.toContain('TOP_SECRET_AUTH')
    expect(raw).not.toContain('SHOULD_NOT_APPEAR')
    expect(raw).not.toContain('QUERY_SECRET')
    expect(raw).not.toContain('MY_JWT_TOKEN')
    expect(raw).not.toContain('Alice')
    const parsed = JSON.parse(raw) as Record<string, unknown>
    expect(parsed.category).toBe('plugin-rpc-error')
    expect(parsed.pluginId).toBe('fy1.douyu-ex-pilot')
    expect(parsed.cookie).toBe('[redacted]')
    expect(parsed.token).toBe('[redacted]')

    // Trigger bounded rotation to test-diag.prev.jsonl.
    for (let i = 0; i < 6; i++) {
      logger.record('gift-icon-proxy', { outcome: 'upstream-status', host: 'gfs-op.douyucdn.cn', status: 502, seq: i })
    }
    const prevPath = path.join(dir, 'logs', 'test-diag.prev.jsonl')
    expect(fs.existsSync(prevPath)).toBe(true)
    expect(fs.statSync(logger.logFilePath).size).toBeLessThanOrEqual(4096)
  })

  it('refuses to write through a hard-linked log target', () => {
    const dir = makeTempDir()
    const logsDir = path.join(dir, 'logs')
    fs.mkdirSync(logsDir, { recursive: true })
    const victim = path.join(dir, 'victim.txt')
    fs.writeFileSync(victim, 'original', 'utf8')
    const target = path.join(logsDir, 'test-diag.jsonl')
    fs.linkSync(victim, target)

    const logger = createTestDiagnosticsLogger(dir, { enabled: true })
    logger.record('session-start', { tag: 'blocked' })
    expect(fs.readFileSync(victim, 'utf8')).toBe('original')
  })
})

describe('attachWebContentsDiagnostics', () => {
  it('captures warnings, errors, CSP logs, and non-aborted load failures while ignoring benign info logs and ERR_ABORTED', () => {
    const dir = makeTempDir()
    const logger = createTestDiagnosticsLogger(dir, { enabled: true })
    const emitter = new EventEmitter() as unknown as DiagnosticWebContentsLike & EventEmitter
    attachWebContentsDiagnostics(logger, emitter, 'player')

    emitter.emit('console-message', { level: 'info', message: 'normal debug noise', lineNumber: 1, sourceId: 'app://app/main.js' })
    emitter.emit('console-message', { level: 'info', message: 'Refused to load image because it violates Content Security Policy', lineNumber: 12, sourceId: 'app://app/assets/index.js?token=abc' })
    emitter.emit('console-message', { level: 'error', message: 'Uncaught TypeError: boom', lineNumber: 42, sourceId: 'app://app/assets/index.js?secret=1' })
    emitter.emit('did-fail-load', {}, -3, 'ERR_ABORTED', 'app://app/', true)
    emitter.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', 'https://example.test/live?sig=secret', false)
    emitter.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 })

    const lines = fs.readFileSync(logger.logFilePath, 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
    expect(lines).toHaveLength(4)
    expect(lines.map(l => l.category)).toEqual(['renderer-console', 'renderer-console', 'renderer-load-failed', 'renderer-gone'])
    expect(lines[0]?.source).toBe('app://app/assets/index.js')
    expect(JSON.stringify(lines)).not.toContain('token=abc')
    expect(JSON.stringify(lines)).not.toContain('secret=1')
    expect(JSON.stringify(lines)).not.toContain('sig=secret')
    expect(lines[2]).toMatchObject({ errorCode: -105, url: 'https://example.test/live', isMainFrame: false })
  })
})
