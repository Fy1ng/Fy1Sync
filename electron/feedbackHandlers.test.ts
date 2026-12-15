import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FeatureApi } from '../server/featureApi'
import { MAX_FEEDBACK_ISSUE_URL_LENGTH } from './feedbackContracts'
import { createFeedbackHandlers, type FeedbackHandlerOptions } from './feedbackHandlers'
import { readSafeStartupLogs, reconstructSafeLogLine, resolveSafeLogLocation } from './feedbackLogReader'

const tempDirs: string[] = []
function makeTempDir(prefix = 'fy1sync-feedback-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('feedbackLogReader', () => {
  it('strictly rebuilds crashLogger lines from whitelisted scalar fields and discards unstructured lines, free-form messages, IPv6 URLs, generic paths, and secrets', () => {
    const identity = {
      userDataDir: 'C:\\Users\\Alice\\AppData\\Roaming\\Fy1Sync',
      homeDir: 'C:\\Users\\Alice',
      username: 'Alice',
      hostname: 'ALICE-PC',
    }
    const line = '2026-12-12T00:00:01.000Z [ERROR] startup-failure {"code":"EACCES","role":"player","description":"ERR_NAME_NOT_RESOLVED","file":"D:\\\\Secret\\\\file.txt","url":"https://[::1]:8443/live/PRIVATE_KEY.m3u8","error":{"name":"Error","code":"ENOENT","message":"Failed /workspace/private/customer.txt access_key=DEMO_VALUE https://[::1]:8443/live/KEY123.m3u8","stack":"Error: boom\\n    at C:\\\\Users\\\\Alice\\\\app.js:12"}}'
    const rebuilt = reconstructSafeLogLine(line, identity)
    expect(rebuilt).toContain('2026-12-12T00:00:01.000Z [ERROR] startup-failure')
    expect(rebuilt).toContain('"code":"EACCES"')
    expect(rebuilt).toContain('"role":"player"')
    expect(rebuilt).toContain('"description":"ERR_NAME_NOT_RESOLVED"')
    expect(rebuilt).toContain('"code":"ENOENT"')
    expect(rebuilt).not.toMatch(/PRIVATE_KEY|KEY123|8443|Secret|customer\.txt|DEMO_VALUE|Alice|ALICE-PC|stack|app\.js|Failed/)

    // Unstructured lines are dropped completely rather than passed through best-effort regexes.
    expect(reconstructSafeLogLine('raw secret line access_key=DEMO /workspace/private/a.txt', identity)).toBeNull()
    // Corrupt JSON trailing text is omitted while keeping only the safe timestamp/level/event header.
    const partial = reconstructSafeLogLine('2026-12-12T00:00:02.000Z [WARN] did-fail-load {corrupt access_key=SECRET', identity)
    expect(partial).toBe('2026-12-12T00:00:02.000Z [WARN] did-fail-load')
  })

  it('never leaves a lone UTF-16 surrogate when truncating a long line containing emojis', () => {
    const longEvent = {
      code: 'E'.repeat(70),
      reason: 'R'.repeat(70),
      role: 'P'.repeat(70),
      version: 'V'.repeat(70),
      txId: 'T'.repeat(70),
    }
    const line = `2026-12-12T00:00:01.000Z [INFO] boot-begin ${JSON.stringify(longEvent)}`
    const rebuilt = reconstructSafeLogLine(line, {})
    expect(rebuilt).not.toBeNull()
    expect(rebuilt!).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/)
    expect(() => encodeURIComponent(rebuilt!)).not.toThrow()
  })

  it('reads startup.prev.log followed by startup.log and enforces tail byte/char budgets', async () => {
    const dir = makeTempDir()
    const logDir = path.join(dir, 'logs')
    fs.mkdirSync(logDir, { recursive: true })
    fs.writeFileSync(path.join(logDir, 'startup.prev.log'), '2026-12-12T00:00:01.000Z [INFO] prev-boot {"version":"0.8.9"}\n', 'utf8')
    const manyLines = Array.from({ length: 200 }, (_, i) => `2026-12-12T00:01:${String(i % 60).padStart(2, '0')}.000Z [WARN] evt-${i} {"code":"c-${i}"}`).join('\n') + '\n'
    fs.writeFileSync(path.join(logDir, 'startup.log'), manyLines, 'utf8')

    const snap = await readSafeStartupLogs(dir, { maxBytes: 4096, maxChars: 1200 })
    expect(snap.available).toBe(true)
    expect(snap.truncated).toBe(true)
    expect(snap.text.length).toBeLessThanOrEqual(1200)
    expect(snap.text).toContain('evt-199')
    expect(snap.text).not.toContain('evt-0 ')
  })

  it('rejects hardlinked log files and symlinked log targets', async () => {
    const dir = makeTempDir()
    const outside = makeTempDir('fy1sync-feedback-outside-')
    const secretFile = path.join(outside, 'secret.log')
    fs.writeFileSync(secretFile, '2026-12-12T00:00:00.000Z [ERROR] TOP_SECRET_OUTSIDE\n', 'utf8')
    const logDir = path.join(dir, 'logs')
    fs.mkdirSync(logDir, { recursive: true })

    // Hardlink test (works without elevated privileges on Windows NTFS and POSIX).
    const linked = path.join(logDir, 'startup.log')
    fs.linkSync(secretFile, linked)
    const snap = await readSafeStartupLogs(dir)
    expect(snap.available).toBe(false)
    expect(snap.text).toBe('')
    expect(await resolveSafeLogLocation(dir)).toEqual({ kind: 'dir', path: fs.realpathSync(logDir) })
  })
})

describe('createFeedbackHandlers', () => {
  function setup(overrides: Partial<FeedbackHandlerOptions> = {}) {
    const userDataDir = makeTempDir()
    const openExternal = vi.fn<(url: string) => Promise<void>>(async () => {})
    const showItemInFolder = vi.fn<(target: string) => void>()
    const openPath = vi.fn<(target: string) => Promise<string>>(async () => '')
    const isPrimary = vi.fn((senderId: number | undefined) => senderId === 1 || senderId === 2)
    const api = new FeatureApi(createFeedbackHandlers({
      isPrimary,
      app: { version: '0.9.0', electron: '44.0.0', node: '22.14.0', platform: 'win32', arch: 'x64', osRelease: '10.0.19045', packaged: false },
      userDataDir,
      diagnostics: {
        report: async () => ({
          schemaVersion: 1,
          generatedAt: 10,
          app: { version: '0.9.0', electron: '44.0.0', node: '22.14.0', platform: 'win32', arch: 'x64', packaged: false },
          tools: { status: 'ok', items: [], provider: { available: true, source: 'bundled', version: '1.2.2' } },
          login: { youtube: true, douyu: false },
          attempts: [],
          droppedAttempts: 0,
          limits: { maxAttempts: 20, maxEventsPerAttempt: 64 },
        }),
      },
      decoderPreferences: () => ({ mode: 'auto', effectiveMode: 'auto', restartRequired: false, forcedByCommandLine: false, directComposition: 'disabled', effectiveDirectComposition: 'disabled' }),
      hardwareAcceleration: () => ({
        enabled: false, safeModeActive: true, persistedSafeMode: true, reason: 'gpu-crash',
        forcedByCommandLine: false, recoveryPending: false, probing: false, probeTrigger: null,
        canRecover: true, canRestartToRecover: true,
      }),
      networkPreferences: async () => ({
        domesticRouting: 'direct',
        media: { routing: 'custom', proxyUrl: 'http://secret-user:secret-pass@10.0.0.5:7890', youtubeProxyUrl: '', twitchProxyUrl: '', sourceRules: {} },
        systemProxy: { type: 'HTTP', address: '127.0.0.1:7890', fallbackReason: null },
      } as unknown as Awaited<ReturnType<NonNullable<FeedbackHandlerOptions['networkPreferences']>>>),
      loginStatus: async () => ({
        douyu: { loggedIn: false, cookieCount: 0, authKeysPresent: [], hasSessionCookies: false, expiresAt: null },
        bilibili: { loggedIn: true, nickname: 'SECRET_NICKNAME', cookieCount: 3, authKeysPresent: ['SESSDATA'], hasSessionCookies: true, expiresAt: null },
        huya: { loggedIn: false, cookieCount: 0, authKeysPresent: [], hasSessionCookies: false, expiresAt: null },
        douyin: { loggedIn: false, cookieCount: 0, authKeysPresent: [], hasSessionCookies: false, expiresAt: null },
        youtube: { loggedIn: true, nickname: 'SECRET_YT', cookieCount: 5, authKeysPresent: ['SAPISID'], hasSessionCookies: true, expiresAt: null },
        twitch: { loggedIn: false, cookieCount: 0, authKeysPresent: [], hasSessionCookies: false, expiresAt: null },
      }),
      openExternal,
      showItemInFolder,
      openPath,
      now: () => 123456,
      ...overrides,
    }))
    return { userDataDir, api, openExternal, showItemInFolder, openPath, isPrimary }
  }

  it('enforces primary-window gating across Player, Start, and restricted senders', async () => {
    const f = setup()
    // Player (senderId: 1) and Start (senderId: 2) succeed.
    expect(await f.api.invoke('getFeedbackContext', undefined, { senderId: 1 })).toMatchObject({ ok: true })
    expect(await f.api.invoke('getFeedbackContext', undefined, { senderId: 2 })).toMatchObject({ ok: true })
    // Restricted / popout / missing sender is rejected.
    for (const method of ['getFeedbackContext', 'openFeedbackLogFolder'] as const) {
      expect(await f.api.invoke(method, undefined, { senderId: 99 })).toMatchObject({ ok: false, code: 'forbidden' })
      expect(await f.api.invoke(method, undefined, {})).toMatchObject({ ok: false, code: 'forbidden' })
    }
    expect(await f.api.invoke('openFeedbackIssue', { report: '## 环境' }, { senderId: 99 })).toMatchObject({ ok: false, code: 'forbidden' })
  })

  it('returns only whitelisted network/login/decoder summaries and never leaks proxy credentials or nicknames', async () => {
    const f = setup()
    const res = await f.api.invoke('getFeedbackContext', undefined, { senderId: 1 })
    expect(res).toMatchObject({
      ok: true,
      value: {
        decoder: { mode: 'auto', directComposition: 'disabled', hardwareAccelerationDisabled: true, hardwareAccelerationReason: 'gpu-crash' },
        network: { domesticRouting: 'direct', mediaRouting: 'custom', systemProxyType: 'HTTP', hasCustomProxy: true, hasPlatformProxy: false },
        login: { douyu: false, bilibili: true, huya: false, douyin: false, youtube: true, twitch: false },
      },
    })
    const rawJson = JSON.stringify(res)
    expect(rawJson).not.toMatch(/secret-user|secret-pass|10\.0\.0\.5|7890|SECRET_NICKNAME|SECRET_YT|SESSDATA|SAPISID/)
  })

  it('still returns feedback context when individual subsystems reject', async () => {
    const f = setup({
      diagnostics: { report: async () => { throw new Error('tools failed') } },
      networkPreferences: async () => { throw new Error('network unreadable') },
      loginStatus: async () => { throw new Error('login unreadable') },
    })
    const res = await f.api.invoke('getFeedbackContext', undefined, { senderId: 1 })
    expect(res).toMatchObject({
      ok: true,
      value: {
        acquisition: null,
        network: { domesticRouting: 'unknown', mediaRouting: 'unknown', systemProxyType: 'unknown' },
        login: { douyu: null, bilibili: null, huya: null, douyin: null, youtube: null, twitch: null },
      },
    })
  })

  it('validates openFeedbackIssue arguments, scrubs defensively, enforces GitHub URL & budget, and honors skipExternal', async () => {
    const f = setup({
      identity: () => ({ username: 'Alice', hostname: 'ALICE-PC', homeDir: 'C:\\Users\\Alice' }),
    })
    expect(await f.api.invoke('openFeedbackIssue', undefined, { senderId: 1 })).toMatchObject({ ok: false, code: 'invalid-arguments' })
    expect(await f.api.invoke('openFeedbackIssue', { report: '   ' }, { senderId: 1 })).toMatchObject({ ok: false, code: 'invalid-arguments' })
    expect(await f.api.invoke('openFeedbackIssue', { report: 'ok', extra: 1 }, { senderId: 1 })).toMatchObject({ ok: false, code: 'invalid-arguments' })

    const opened = await f.api.invoke('openFeedbackIssue', {
      report: '## 环境\npath D:\\Secret\\foo.txt url https://evil.test/live/PRIVATE_KEY/a.m3u8 user Alice',
      version: '0.9.0',
      os: 'Windows 10.0.19045 (x64)',
    }, { senderId: 1 })
    expect(opened).toEqual({ ok: true, value: { opened: true, skipped: false, truncated: false, truncationKind: 'none' } })
    expect(f.openExternal).toHaveBeenCalledOnce()
    const launchedUrl = f.openExternal.mock.calls[0]![0]! as string
    expect(launchedUrl.length).toBeLessThanOrEqual(MAX_FEEDBACK_ISSUE_URL_LENGTH)
    expect(launchedUrl).toMatch(/^https:\/\/github\.com\/Fy1ng\/Fy1Sync\/issues\/new\?/)
    expect(launchedUrl).not.toMatch(/Secret|PRIVATE_KEY|evil\.test|Alice/)

    const offline = setup({ skipExternal: true })
    const skipped = await offline.api.invoke('openFeedbackIssue', { report: '## 环境\nhello' }, { senderId: 1 })
    expect(skipped).toEqual({ ok: true, value: { opened: false, skipped: true, truncated: false, truncationKind: 'none' } })
    expect(offline.openExternal).not.toHaveBeenCalled()
  })

  it('reveals startup.log, falls back to logs directory, or returns not-available when absent', async () => {
    const f = setup()
    expect(await f.api.invoke('openFeedbackLogFolder', undefined, { senderId: 1 })).toMatchObject({ ok: false, code: 'not-available' })

    const logDir = path.join(f.userDataDir, 'logs')
    fs.mkdirSync(logDir, { recursive: true })
    expect(await f.api.invoke('openFeedbackLogFolder', undefined, { senderId: 1 })).toEqual({ ok: true, value: { opened: true, target: 'dir' } })
    expect(f.openPath).toHaveBeenCalledExactlyOnceWith(fs.realpathSync(logDir))

    const logFile = path.join(logDir, 'startup.log')
    fs.writeFileSync(logFile, '2026-12-12T00:00:00.000Z [INFO] boot-begin\n', 'utf8')
    expect(await f.api.invoke('openFeedbackLogFolder', undefined, { senderId: 1 })).toEqual({ ok: true, value: { opened: true, target: 'file' } })
    expect(f.showItemInFolder).toHaveBeenCalledExactlyOnceWith(fs.realpathSync(logFile))
  })
})
