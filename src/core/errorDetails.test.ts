import { describe, expect, it } from 'vitest'
import { displayError, errorDetails, ERROR_DETAIL_LIMITS, hasAdditionalErrorDetails, isBasicSelfExplanatoryError, shouldShowErrorDetails } from './errorDetails'

describe('local error details', () => {
  it('retains the original exception, network code and cause beside a public summary', () => {
    const cause = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED', syscall: 'connect' })
    const value = displayError(new TypeError('fetch failed', { cause }), '网络连接失败')
    expect(value.message).toBe('网络连接失败')
    expect(value.detail).toMatchObject({ name: 'TypeError', message: 'fetch failed', cause: { message: 'connect ECONNREFUSED', code: 'ECONNREFUSED', syscall: 'connect' } })
  })
  it('removes authentication fields, URL secrets and session objects before display', () => {
    const value = errorDetails({ status: 429, message: 'GET https://alice:secret@example.com/api?token=abc&room=123 Bearer abc.def.ghi',
      responseBody: '{"token":"private-value","message":"Rate Limited"}', token: 'private-token', headers: { cookie: 'session-cookie' },
      config: { password: 'private-password' }, cause: { apiKey: 'private-key', message: 'Cookie: sid=private-cookie' } })
    const output = JSON.stringify(value)
    for (const secret of ['alice', 'secret@', 'abc.def.ghi', 'private-value', 'private-token', 'session-cookie', 'private-password', 'private-key', 'private-cookie', 'room=123']) expect(output).not.toContain(secret)
    expect(value.status).toBe(429)
    expect(output).toContain('Rate Limited')
  })
  it('does not invoke accessors or retain recursive and excessive data', () => {
    const value: Record<string, unknown> = { message: 'x'.repeat(50000) }
    Object.defineProperty(value, 'danger', { enumerable: true, get() { throw new Error('Getter executed') } })
    value.cause = value
    const detail = errorDetails(value)
    expect(detail.danger).toBe('[accessor omitted]')
    expect(detail.cause).toBe('[circular]')
    expect(String(detail.message).length).toBeLessThanOrEqual(ERROR_DETAIL_LIMITS.string)
    expect(() => JSON.stringify(errorDetails(new Proxy({}, { ownKeys() { throw new Error('blocked') } })))).not.toThrow()
  })
  it('redacts platform credentials and native JSON input previews in renderer errors', () => {
    const detail = errorDetails({
      SESSDATA: 'session-value',
      bili_jct: 'bili-csrf-value',
      acf_stk: 'douyu-stk-value',
      sid_tt: 'douyin-sidtt-value',
      LOGIN_INFO: 'youtube-login-value',
      __Secure_1PSIDTS: 'ignored',
      '__Secure-1PSIDTS': 'youtube-psidts-value',
      privateKey: 'key-value',
      message: 'SESSDATA=inline-session; bili_jct=inline-bili-csrf; acf_stk=inline-douyu-stk; sid_tt=inline-sidtt; PRIVATE_COOKIE=inline-cookie; SAPISID=inline-auth; LOGIN_INFO=inline-login; SIDCC=inline-sidcc; __Secure-1PSIDTS=inline-psidts',
      cause: new SyntaxError('Unexpected token \'P\', "PRIVATE secret response" is not valid JSON'),
    })
    const serialized = JSON.stringify(detail)
    for (const value of ['session-value', 'bili-csrf-value', 'douyu-stk-value', 'douyin-sidtt-value', 'youtube-login-value', 'youtube-psidts-value', 'key-value', 'inline-session', 'inline-bili-csrf', 'inline-douyu-stk', 'inline-sidtt', 'inline-cookie', 'inline-auth', 'inline-login', 'inline-sidcc', 'inline-psidts', 'PRIVATE secret']) {
      expect(serialized).not.toContain(value)
    }
    expect(serialized).toContain('SyntaxError')
  })
  it('retains native DOM exception fields when a browser operation is denied', () => {
    expect(errorDetails(new DOMException('User gesture required', 'NotAllowedError'))).toMatchObject({ name: 'NotAllowedError', message: 'User gesture required' })
  })
  it('keeps redaction stable as the same fields cross main and renderer boundaries', () => {
    const first = errorDetails({ message: 'Cookie=secret', cause: { message: 'token=secret' } })
    expect(errorDetails(errorDetails(first))).toEqual(first)
  })
  it.each([
    '内容不能为空',
    { message: '内容不能为空' },
    { ok: false, message: ' 内容不能为空 ', detail: { message: '内容不能为空', optional: null, items: [], token: 'secret-value' } },
    { detail: { message: '内容不能为空' } },
    undefined,
  ])('does not treat a repeated summary or unusable fields as diagnostics: %j', value => {
    expect(hasAdditionalErrorDetails(errorDetails(value), '内容不能为空')).toBe(false)
  })
  it.each([
    { message: '读取失败', code: 'READ_FAILED' },
    { message: '读取失败', detail: { status: 429 } },
    { message: '读取失败', stage: 'download' },
    { message: '读取失败', cause: { message: 'ECONNREFUSED' } },
    { message: 'fetch failed' },
    { ok: true, value: {} },
  ])('recognizes fields or lower-level text not already visible: %j', value => {
    expect(hasAdditionalErrorDetails(errorDetails(value), '读取失败')).toBe(true)
  })
  it('does not count redaction itself as a difference from the visible summary', () => {
    const message = 'Cookie: sid=sample'
    expect(hasAdditionalErrorDetails(errorDetails({ message }), message)).toBe(false)
  })
  it('redacts socks/ws URLs, OAuth headers, domestic cookie keys, and double-backslash or spaced user paths', () => {
    const detail = errorDetails({
      bili_jct: 'secret-csrf',
      acf_stk: 'secret-stk',
      sid_tt: 'secret-sidtt',
      message: [
        'proxy socks5h://alice:proxy-pass@127.0.0.1:1080/p?key=1',
        'socket wss://bob:ws-pass@chat.example.com/ws?token=ws-tok#frag',
        'OAuth twitch-secret-oauth-token',
        'bili_jct=inline-jct; acf_stk=inline-stk; sid_tt=inline-sidtt',
        'path1 C:\\\\Users\\\\Alice Smith\\\\AppData\\\\Local\\\\Fy1Sync',
        'path2 C:\\Users\\Bob Jones\\AppData\\Roaming\\Fy1Sync',
        'path3 /Users/Carol White/Library/Application Support/Fy1Sync',
      ].join(' | '),
    })
    const serialized = JSON.stringify(detail)
    for (const secret of [
      'secret-csrf', 'secret-stk', 'secret-sidtt',
      'proxy-pass', 'ws-pass', 'ws-tok', 'twitch-secret-oauth-token',
      'inline-jct', 'inline-stk', 'inline-sidtt',
      'Alice Smith', 'Bob Jones', 'Carol White',
    ]) {
      expect(serialized).not.toContain(secret)
    }
    expect(serialized).toContain('127.0.0.1:1080')
    expect(serialized).toContain('chat.example.com/ws')
    expect(serialized).toContain('OAuth [redacted]')
    expect(serialized).toContain('[user]')
  })

  it.each([
    'manual-cookie-too-large',
    'manual-cookie-invalid-format',
    'manual-cookie-missing-auth',
    'manual-cookie-expired',
  ])('treats manual cookie validation error %s as self-explanatory', (code) => {
    expect(isBasicSelfExplanatoryError({ ok: false, code, message: '手动导入提示' })).toBe(true)
  })

  it('treats platform danmaku business rules as self-explanatory while keeping technical send failures inspectable', () => {
    const selfExplanatoryCases = [
      { reason: 'silent-filtered', status: 200, platformCode: 0, filterType: 'global-keyword' },
      { reason: 'silent-filtered', status: 200, platformCode: 0, filterType: 'room-keyword' },
      { reason: 'silent-filtered', status: 200, platformCode: 0, filterType: 'prohibited-word' },
      { reason: 'rate-limited', status: 429, retryAfter: '30' },
      { reason: 'rate-limited', status: 200, platformCode: 10031 },
      { reason: 'length-exceeded', status: 200, platformCode: 1003212 },
      { reason: 'color-not-unlocked', httpStatus: 200, platformCode: -500 },
      { status: 'failed', message: '尚未解锁颜色', diagnostic: { reason: 'color-not-unlocked', httpStatus: 200, platformCode: -500 } },
      { code: 'douyu-cooldown-active', reason: 'cooldown-active' },
      { code: 'douyu-length-exceeded', reason: 'length-exceeded' },
      { code: 'douyu-account-not-eligible', reason: 'account-not-eligible' },
      { code: 'douyu-chatres-rejected', reason: 'chatres-rejected', res: 2, match: 'match' },
      { code: 'douyu-chatres-rejected', reason: 'chatres-rejected', res: 289, match: 'match' },
      { code: 'douyu-chatres-rejected', reason: 'chatres-rejected', res: 290, match: 'match' },
      { reason: 'bind-phone-required', platformCode: 905 },
      { code: 'huya-room-locked' },
      { reason: 'room-locked' },
      { code: 'huya-account-changed' },
    ]
    for (const item of selfExplanatoryCases) {
      expect(isBasicSelfExplanatoryError(item)).toBe(true)
      expect(shouldShowErrorDetails(item, errorDetails(item), '提示文案')).toBe(false)
    }

    const inspectableTechnicalCases = [
      { code: 'network', reason: 'rate-limited', status: 429, retryAfterSeconds: 60 },
      { ok: false, code: 'network', detail: { reason: 'rate-limited', status: 429 } },
      { code: 'douyin-room-invalid', status: 200 },
      { reason: 'http-rejected', status: 502, statusText: 'Bad Gateway' },
      { reason: 'invalid-receipt', status: 200, statusText: 'OK' },
      { reason: 'csrf-invalid', status: 200, platformCode: -111 },
      { reason: 'platform-rejected', status: 200, platformCode: -400 },
      { reason: 'verify-cookie-failed', validateCode: 4 },
      { reason: 'channel-unavailable', code: 'huya-send-channel-unavailable' },
      { reason: 'verification-required', status: 200, guardResult: 6 },
      { code: 'douyu-chatres-rejected', reason: 'chatres-rejected', res: 289, match: 'unassociated' },
      { code: 'douyu-chatres-rejected', reason: 'chatres-rejected', res: 206, match: 'match' },
      { code: 'douyu-gateway-closed-after-dispatch', reason: 'gateway-closed-after-dispatch', closeCode: 1006 },
      new TypeError('fetch failed'),
    ]
    for (const item of inspectableTechnicalCases) {
      expect(isBasicSelfExplanatoryError(item)).toBe(false)
      expect(shouldShowErrorDetails(item, errorDetails(item), '提示文案')).toBe(true)
    }
  })

  it('redacts RTMP/RTMPS credentials, stream keys, query tails, and truncated RTMP strings in error details', () => {
    const detail = errorDetails({
      message: [
        'connect rtmps://alice:secret@edge.example.com:8443/live/STREAM_KEY_123?auth=TOK failed',
        'bad rtmp://user:truncated-secret-without-slash',
        'port80 rtmp://edge.example.com:80/live/ANOTHER_SECRET',
      ].join('\n'),
    })
    const serialized = JSON.stringify(detail)
    for (const secret of ['alice', 'secret', 'STREAM_KEY_123', 'TOK', 'truncated-secret-without-slash', 'ANOTHER_SECRET']) {
      expect(serialized).not.toContain(secret)
    }
    expect(serialized).toContain('rtmps://edge.example.com:8443/ [redacted]')
    expect(serialized).toContain('[invalid RTMP URL omitted]')
    expect(serialized).toContain('rtmp://edge.example.com:80/ [redacted]')
  })
})
