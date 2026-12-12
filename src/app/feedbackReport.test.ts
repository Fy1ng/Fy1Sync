import { describe, expect, it } from 'vitest'
import {
  FEEDBACK_GITHUB_ISSUE_BASE_URL,
  MAX_FEEDBACK_ISSUE_URL_LENGTH,
  type FeedbackContext,
} from '../../electron/feedbackContracts'
import {
  buildGitHubFeedbackUrl,
  formatCrashFallbackReport,
  formatFeedbackPlatformOs,
  formatFeedbackReport,
  formatFeedbackVersion,
  pickSafeRendererSettings,
  scrubFeedbackText,
} from './feedbackReport'
import { DEFAULT_SETTINGS } from './settings'

function makeContext(overrides: Partial<FeedbackContext> = {}): FeedbackContext {
  return {
    schemaVersion: 1,
    generatedAt: 1_700_000_000_000,
    app: {
      version: '0.9.0',
      electron: '44.0.0',
      node: '22.14.0',
      platform: 'win32',
      arch: 'x64',
      osRelease: '10.0.19045',
      packaged: true,
    },
    acquisition: {
      schemaVersion: 1,
      generatedAt: 1_700_000_000_000,
      app: { version: '0.9.0', electron: '44.0.0', node: '22.14.0', platform: 'win32', arch: 'x64', packaged: true },
      tools: {
        status: 'ok',
        items: [
          { name: 'ffmpeg', available: true, source: 'bundled', version: '8.1.3' },
          { name: 'ffprobe', available: true, source: 'bundled', version: '8.1.3' },
          { name: 'yt-dlp', available: true, source: 'managed', version: '2026.11.01' },
        ],
        provider: { available: true, source: 'bundled', version: '1.2.2' },
      },
      login: { youtube: true, douyu: false },
      attempts: [
        {
          id: 1,
          startedAt: 100,
          endedAt: 120,
          role: 'official',
          operation: 'open',
          status: 'failed',
          droppedEvents: 0,
          events: [
            { at: 100, stage: 'resolve', status: 'failed', code: 'tool-not-executable', route: 'direct' },
            { at: 120, stage: 'complete', status: 'failed', code: 'tool-not-executable' },
          ],
        },
      ],
      droppedAttempts: 0,
      limits: { maxAttempts: 20, maxEventsPerAttempt: 64 },
    },
    decoder: {
      mode: 'auto',
      directComposition: 'disabled',
      hardwareAccelerationDisabled: false,
      hardwareAccelerationReason: null,
    },
    network: {
      domesticRouting: 'direct',
      mediaRouting: 'platform',
      systemProxyType: 'HTTP',
      hasCustomProxy: false,
      hasPlatformProxy: true,
    },
    login: {
      douyu: false,
      bilibili: true,
      huya: false,
      douyin: false,
      youtube: true,
      twitch: false,
    },
    log: {
      available: true,
      text: '2026-12-12T00:00:00.000Z [INFO] boot-begin {"version":"0.9.0"}\n2026-12-12T00:01:00.000Z [WARN] did-fail-load {"code":-105}',
      truncated: false,
      lineCount: 2,
    },
    ...overrides,
  }
}

describe('scrubFeedbackText', () => {
  it('removes full URLs including private stream paths, non-home absolute paths, UNC shares, IPs, emails, and identity tokens', () => {
    const raw = [
      'stream https://cdn.example.com/live/SECRET_STREAM_KEY/index.m3u8?token=abc',
      'ipv6 https://[2001:db8::1]:8443/live/PRIVATE_IPV6_KEY.m3u8',
      'rtmp rtmp://user:pass@stream.internal/app/PRIVATE_KEY',
      'proto //stream.example.org/private/room/123',
      'win D:\\PrivateProjects\\SecretDir\\app.exe',
      'jsonpath "C:\\\\Users\\\\Alice\\\\AppData\\\\Roaming\\\\Fy1Sync\\\\logs\\\\startup.log"',
      'unc \\\\CORP-NAS\\PrivateShare\\video.mp4',
      'posix /opt/secret-company/bin/ffmpeg and /workspace/private/customer.txt and /项目/private/file.txt',
      'stack Error: failed\n    at loadStream (/workspace/private/loader.ts:42:5)',
      'kv access_key=DEMO_ACCESS_VALUE secret_token=DEMO_SECRET_TOKEN',
      'email alice@company.example ip 192.168.1.42 loopback 127.0.0.1',
      'host WORKSTATION-99 user Alice cookie SESSDATA=secret123',
      'safe-prose 已登录 哔哩哔哩 / YouTube [画面/打开] Electron 44.0.0 / Node 22.14.0',
    ].join('\n')

    const scrubbed = scrubFeedbackText(raw, {
      userDataDir: 'C:\\Users\\Alice\\AppData\\Roaming\\Fy1Sync',
      homeDir: 'C:\\Users\\Alice',
      username: 'Alice',
      hostname: 'WORKSTATION-99',
    })

    expect(scrubbed).not.toMatch(/SECRET_STREAM_KEY|PRIVATE_IPV6_KEY|8443|PRIVATE_KEY|cdn\.example\.com|stream\.internal|stream\.example\.org/)
    expect(scrubbed).not.toMatch(/PrivateProjects|SecretDir|CORP-NAS|PrivateShare|secret-company|customer\.txt|\/项目\/|file\.txt|loader\.ts|DEMO_ACCESS_VALUE|DEMO_SECRET_TOKEN|Alice|WORKSTATION-99|alice@company|192\.168\.1\.42|secret123/)
    expect(scrubbed).toContain('已登录 哔哩哔哩 / YouTube [画面/打开] Electron 44.0.0 / Node 22.14.0')
    expect(scrubbed).toContain('[url]')
    expect(scrubbed).toContain('[path]')
    expect(scrubbed).toContain('[unc-path]')
    expect(scrubbed).toContain('[email]')
    expect(scrubbed).toContain('[ip]')
    expect(scrubbed).toContain('127.0.0.1')
    expect(scrubbed).toContain('[host]')
    expect(scrubbed).toContain('[user]')
  })
})

describe('formatFeedbackReport', () => {
  it('formats environment, tools, settings, diagnostics, and optional log without leaking blocked words or raw stall hints', () => {
    const settings = {
      ...DEFAULT_SETTINGS,
      danmaku: {
        ...DEFAULT_SETTINGS.danmaku,
        filter: {
          ...DEFAULT_SETTINGS.danmaku.filter,
          blockedKeywords: ['PRIVATE_KEYWORD'],
          blockedPatterns: ['PRIVATE_REGEX'],
          blockedUsers: ['PRIVATE_UID'],
        },
      },
    }
    const playback = {
      version: 1,
      official: {
        samples: [{ at: 1000, currentTime: 10, readyState: 4, paused: false, seeking: false, bufferAhead: 3.2, droppedFramesDelta: 0, timerLateMs: 0 }],
        lastStall: { durationMs: 2500, category: 'fetch', ongoing: false, hint: 'PRIVATE_STALL_HINT' },
      },
      commentary: { samples: [], lastStall: null },
    }
    const ctx = makeContext({
      log: {
        available: true,
        text: '2026-12-12T00:00:00.000Z [WARN] test-event {"message":"contains ```fence```"}',
        truncated: false,
        lineCount: 1,
      },
    })

    const withLog = formatFeedbackReport({
      context: ctx,
      playback,
      settings: pickSafeRendererSettings(settings),
      includeLog: true,
      locale: 'zh-CN',
    })
    expect(withLog).toContain('## 环境')
    expect(withLog).toContain('Fy1Sync: 0.9.0（正式打包）')
    expect(withLog).toContain('Windows 10.0.19045 (x64)')
    expect(withLog).toContain('## 工具与登录态')
    expect(withLog).toContain('yt-dlp: 2026.11.01（在线更新）')
    expect(withLog).toContain('已登录 哔哩哔哩 / YouTube')
    expect(withLog).toContain('防全屏闪烁兼容 开')
    expect(withLog).toContain('tool-not-executable')
    expect(withLog).toContain('最近卡顿 2.5s (fetch)')
    expect(withLog).toContain('灵敏度 标准')
    expect(withLog).toContain('## 最近日志')

    const customReport = formatFeedbackReport({
      context: ctx,
      playback,
      settings: pickSafeRendererSettings({
        ...settings,
        autoSwitchCommentary: true,
        autoSwitchSensitivity: { preset: 'custom', visual: 80, divergeSeconds: 4, recoverSeconds: 2.5 },
      }),
      includeLog: false,
      locale: 'zh-CN',
    })
    expect(customReport).toContain('灵敏度 自定义(差异80%/切出4s/切回2.5s)')
    expect(withLog).not.toContain('PRIVATE_KEYWORD')
    expect(withLog).not.toContain('PRIVATE_REGEX')
    expect(withLog).not.toContain('PRIVATE_UID')
    expect(withLog).not.toContain('PRIVATE_STALL_HINT')
    // Backtick fence inside log content is neutralized so it cannot break out of the code block.
    expect(withLog).not.toContain('```fence```')

    const withoutLog = formatFeedbackReport({
      context: ctx,
      playback,
      settings: pickSafeRendererSettings(settings),
      includeLog: false,
      locale: 'zh-CN',
    })
    expect(withoutLog).not.toContain('## 最近日志')
    expect(formatFeedbackVersion(ctx.app)).toBe('0.9.0')
    expect(formatFeedbackPlatformOs(ctx.app)).toBe('Windows 10.0.19045 (x64)')
  })

  it('includes scrubbed triggering error and telemetry summary when launched from an in-app problem entry', () => {
    const report = formatFeedbackReport({
      context: makeContext(),
      playback: null,
      settings: pickSafeRendererSettings(DEFAULT_SETTINGS),
      includeLog: false,
      trigger: {
        summary: '拉流失败 https://[::1]:8443/live/PRIVATE_KEY.m3u8',
        detail: {
          code: 'upstream-request-failed',
          status: 502,
          message: 'Error at /项目/private/loader.ts access_key=SECRET_VAL',
          stack: 'Error: boom\n    at C:\\Users\\Alice\\app.js:12',
          token: 'SECRET_TOKEN',
        },
        telemetrySummary: 'Fy1Sync 播放统计摘要\nFPS: 60\n```injected```\nhttps://cdn.example/secret/key.m3u8',
      },
    })
    expect(report).toContain('## 触发报错')
    expect(report).toContain('upstream-request-failed')
    expect(report).toContain('status: 502')
    expect(report).toContain('## 实时播放统计')
    expect(report).toContain('FPS: 60')
    expect(report).not.toMatch(/PRIVATE_KEY|8443|\/项目\/|SECRET_VAL|SECRET_TOKEN|Alice|app\.js|cdn\.example|```injected```/)

    const crashReport = formatCrashFallbackReport(
      Object.assign(
        new Error('EACCES: permission denied, open C:\\Users\\alice\\Private Project\\Fy1Sync\\update.json https://evil.test/live/KEY.m3u8'),
        { code: 'ERR_RENDER' },
      ),
      'win32',
      'zh-CN',
    )
    expect(crashReport).toContain('渲染界面异常崩溃')
    expect(crashReport).toContain('ERR_RENDER')
    expect(crashReport).not.toMatch(/alice|Private Project|update\.json|evil\.test|KEY\.m3u8|ErrorBoundary\.tsx/)
    expect(crashReport).toContain('[path]')
  })
})

describe('buildGitHubFeedbackUrl', () => {
  it('prefills bug_report.yml fields without truncation when within budget', () => {
    const report = formatFeedbackReport({
      context: makeContext(),
      playback: null,
      settings: pickSafeRendererSettings(DEFAULT_SETTINGS),
      includeLog: true,
      locale: 'zh-CN',
    })
    const result = buildGitHubFeedbackUrl({ report, version: '0.9.0', os: 'Windows 10.0.19045 (x64)' })
    expect(result.truncated).toBe(false)
    expect(result.url.length).toBeLessThanOrEqual(MAX_FEEDBACK_ISSUE_URL_LENGTH)
    const parsed = new URL(result.url)
    expect(`${parsed.origin}${parsed.pathname}`).toBe(FEEDBACK_GITHUB_ISSUE_BASE_URL)
    expect(parsed.searchParams.get('template')).toBe('bug_report.yml')
    expect(parsed.searchParams.get('version')).toBe('0.9.0')
    expect(parsed.searchParams.get('os')).toBe('Windows 10.0.19045 (x64)')
    expect(parsed.searchParams.get('diagnostics')).toContain('tool-not-executable')
    expect(parsed.searchParams.get('diagnostics')).toContain('boot-begin')
  })

  it('trims oldest log lines first while keeping newest log lines within MAX_FEEDBACK_ISSUE_URL_LENGTH', () => {
    const logLines = Array.from({ length: 120 }, (_, i) => `2026-12-12T00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z [WARN] log-entry-${i} {"code":"err-${i}"}`)
    const report = formatFeedbackReport({
      context: makeContext({ log: { available: true, text: logLines.join('\n'), truncated: false, lineCount: logLines.length } }),
      playback: null,
      settings: pickSafeRendererSettings(DEFAULT_SETTINGS),
      includeLog: true,
    })
    const result = buildGitHubFeedbackUrl({ report, version: '0.9.0', os: 'Windows 10.0.19045 (x64)' })
    expect(result.truncated).toBe(true)
    expect(result.truncationKind).toBe('log-tail')
    expect(result.url.length).toBeLessThanOrEqual(MAX_FEEDBACK_ISSUE_URL_LENGTH)
    const diagnostics = new URL(result.url).searchParams.get('diagnostics') ?? ''
    expect(diagnostics).toContain('log-entry-119')
    expect(diagnostics).not.toContain('log-entry-0 ')
    expect(diagnostics).toContain('更早日志已省略')
  })

  it('still stays under MAX_FEEDBACK_ISSUE_URL_LENGTH even when the base report without logs overflows the budget', () => {
    const attempts = Array.from({ length: 20 }, (_, idx) => ({
      id: idx + 1,
      startedAt: 100 + idx,
      endedAt: 120 + idx,
      role: 'official' as const,
      operation: 'open' as const,
      status: 'failed' as const,
      droppedEvents: 0,
      events: Array.from({ length: 10 }, (_, evIdx) => ({
        at: 100 + evIdx,
        stage: 'hls' as const,
        status: 'failed' as const,
        code: 'upstream-request-failed' as const,
        route: 'http' as const,
        routeReason: 'proxy-resolution-failed' as const,
        client: 'web_safari' as const,
        warnings: ['authentication', 'token-provider', 'network'] as ('authentication' | 'token-provider' | 'network')[],
      })),
    }))
    const ctx = makeContext({
      acquisition: {
        ...makeContext().acquisition!,
        attempts,
      },
    })
    const reportWithoutLog = formatFeedbackReport({
      context: ctx,
      playback: null,
      settings: pickSafeRendererSettings(DEFAULT_SETTINGS),
      includeLog: false,
    })
    // Verify the un-truncated encoded URL would genuinely overflow the 7500 budget.
    expect(encodeURIComponent(reportWithoutLog).length).toBeGreaterThan(MAX_FEEDBACK_ISSUE_URL_LENGTH)

    const result = buildGitHubFeedbackUrl({ report: reportWithoutLog, version: '0.9.0', os: 'Windows 10.0.19045 (x64)' })
    expect(result.truncated).toBe(true)
    expect(result.truncationKind).toBe('summary')
    expect(result.url.length).toBeLessThanOrEqual(MAX_FEEDBACK_ISSUE_URL_LENGTH)
    const diagnostics = new URL(result.url).searchParams.get('diagnostics') ?? ''
    expect(diagnostics).toContain('#20')
    expect(diagnostics).toContain('## 环境')
  })

  it('never splits UTF-16 surrogate pairs during hard-floor truncation', () => {
    const huge = `## 环境\n\n${'😀'.repeat(2000)}`
    const result = buildGitHubFeedbackUrl({ report: huge, version: '0.9.0', os: 'Windows', maxUrlLength: 900 })
    expect(result.truncated).toBe(true)
    expect(result.url.length).toBeLessThanOrEqual(900)
    // Decoding via URL searchParams throws or produces lone surrogates if a pair was split.
    const diagnostics = new URL(result.url).searchParams.get('diagnostics') ?? ''
    expect(diagnostics).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/)
  })

  it('sanitizes pre-existing lone UTF-16 surrogates instead of throwing URIError', () => {
    const malformed = `## 环境\n\n- note: prefix \uD83D middle \uDC00 suffix`
    const result = buildGitHubFeedbackUrl({ report: malformed, version: '0.9.0', os: 'Windows' })
    expect(result.url.length).toBeLessThanOrEqual(MAX_FEEDBACK_ISSUE_URL_LENGTH)
    expect(new URL(result.url).searchParams.get('diagnostics')).toContain('\uFFFD')
  })
})
