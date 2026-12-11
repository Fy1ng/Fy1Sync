import { describe, expect, it } from 'vitest'
import { classifyFfmpegStderr, classifyNetworkFailure, isNonRetryableStreamFailure, StreamFailureError, streamFailureForCode, streamFailureHint } from './networkFailure'

describe('sanitized stream failures', () => {
  it.each([
    [{ code: 'ECONNREFUSED' }, 'connect', 'connection-refused'],
    [{ cause: { code: 'ENOTFOUND' } }, 'connect', 'dns-failed'],
    [{ cause: { code: 'CERT_HAS_EXPIRED' } }, 'connect', 'tls-certificate'],
    [{ statusCode: 407 }, 'proxy', 'proxy-rejected'],
    [{ status: 429 }, 'http', 'http-429'],
    [{ message: 'Server returned 404 https://private.invalid/?token=PRIVATE Cookie=PRIVATE' }, 'http', 'http-404'],
    [new Error('Cookie=PRIVATE https://private.invalid/?token=PRIVATE'), 'connect', 'connection-failed'],
  ])('classifies fixed public text while preserving redacted original fields', (error, stage, code) => {
    const result = classifyNetworkFailure(error)
    expect(result).toMatchObject({ stage, code })
    expect(result.message).not.toMatch(/PRIVATE|private\.invalid|token=|Cookie/)
    expect(JSON.stringify(result.detail)).not.toContain('PRIVATE')
    expect(result.detail).toBeDefined()
  })
  it.each(['resolve', 'proxy', 'connect', 'http', 'stall', 'playback-not-ready'] as const)('preserves the structured %s stage', stage => {
    const failure = classifyNetworkFailure(undefined, stage)
    expect(classifyNetworkFailure(new StreamFailureError(failure))).toMatchObject({ code: failure.code, stage: failure.stage })
  })
  it('ignores unrecognized FFmpeg diagnostics', () => {
    expect(classifyFfmpegStderr('Cookie=PRIVATE https://private.invalid/?token=PRIVATE')).toBeUndefined()
  })
  it.each(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT'])('attributes %s to an explicitly selected proxy', code => {
    expect(classifyNetworkFailure({ cause: { code } }, 'proxy')).toMatchObject({ stage: 'proxy', code: 'proxy-unreachable' })
  })
  it('preserves nested certificate failures under a proxy wrapper', () => {
    expect(classifyNetworkFailure({ code: 'UND_ERR_PRX_TLS', cause: { code: 'CERT_HAS_EXPIRED' } }, 'proxy'))
      .toMatchObject({ stage: 'connect', code: 'tls-certificate' })
  })
  it.each([403, 407, 502])('recognizes undici CONNECT rejection %d from its static message format', status => {
    expect(classifyNetworkFailure(new TypeError('fetch failed', { cause: {
      code: 'UND_ERR_ABORTED', message: `Proxy response (${status}) !== 200 when HTTP Tunneling`,
    } }), 'proxy')).toMatchObject({ stage: 'proxy', code: 'proxy-rejected' })
  })
  it.each([
    ['dns-failed', 'connect', 'dns-failed'],
    ['upstream-failed', 'connect', 'upstream-request-failed'],
    ['too-many-redirects', 'http', 'redirect-limit'],
    ['invalid-url', 'resolve', 'invalid-url'],
    ['bad-scheme', 'resolve', 'bad-scheme'],
    ['bad-port', 'resolve', 'bad-port'],
    ['host-not-allowed', 'resolve', 'host-not-allowed'],
  ])('classifies ProxyError reason %s independently of its private detail', (reason, stage, code) => {
    const result = classifyNetworkFailure({ name: 'ProxyError', reason, status: 403,
      message: 'upstream diagnostic https://signed.invalid/?token=PRIVATE Cookie=PRIVATE' })
    expect(result).toMatchObject({ stage, code })
    expect(result.message).not.toBe('目标地址未通过安全检查.')
    expect(result.message).not.toMatch(/upstream diagnostic|signed\.invalid|token=|Cookie/)
    expect(JSON.stringify(result.detail)).not.toContain('PRIVATE')
    expect(result.detail?.message).toContain('upstream diagnostic')
  })
  it.each([
    ['Invalid data found when processing input https://signed.invalid/?token=PRIVATE', 'media-format-invalid'],
    ['moov atom not found: Cookie=PRIVATE', 'media-format-invalid'],
    ['Unknown decoder private-codec', 'media-codec-unsupported'],
    ['Could not find codec parameters for stream 0', 'media-codec-unsupported'],
  ])('classifies media format diagnostics and redacts their original stderr', (text, code) => {
    expect(classifyFfmpegStderr(text)).toMatchObject({ stage: 'playback-not-ready', code })
    expect(classifyFfmpegStderr(text)?.message).not.toMatch(/PRIVATE|signed\.invalid|private-codec|token=|Cookie/)
    expect(JSON.stringify(classifyFfmpegStderr(text)?.detail)).not.toContain('PRIVATE')
    expect(classifyFfmpegStderr(text)?.detail?.stderr).toBeDefined()
  })
  it('does not mislabel a generic input-opening failure as invalid media', () => {
    expect(classifyFfmpegStderr('Error opening input: Immediate exit requested')).toBeUndefined()
  })
  it('reconstructs only recognized public failures and their actionable hints', () => {
    expect(streamFailureForCode('http-503')).toEqual({ stage: 'http', code: 'http-503', status: 503, message: '服务器返回 HTTP 503' })
    expect(streamFailureForCode('http-407')).toMatchObject({ stage: 'proxy', code: 'proxy-rejected' })
    expect(streamFailureHint('dns-failed')).toContain('DNS')
    expect(streamFailureHint('proxy-unreachable')).toContain('代理')
    expect(streamFailureHint('tls-certificate')).toContain('证书')
    expect(streamFailureForCode('http-200')).toBeUndefined()
    expect(streamFailureForCode('toString')).toBeUndefined()
    expect(streamFailureForCode('PRIVATE https://signed.invalid')).toBeUndefined()
  })

  it('reconstructs network-storage-untrusted as a fixed proxy-stage failure distinct from proxy-type-unsupported', () => {
    const storage = streamFailureForCode('network-storage-untrusted')
    expect(storage).toEqual({ code: 'network-storage-untrusted', stage: 'proxy', message: '网络配置文件权限或所有者校验失败，已阻止使用不安全配置' })
    expect(streamFailureHint('network-storage-untrusted')).toContain('代理')
    expect(isNonRetryableStreamFailure(storage)).toBe(true)
    const unsupported = streamFailureForCode('proxy-type-unsupported')
    expect(unsupported).toMatchObject({ stage: 'proxy', code: 'proxy-type-unsupported' })
    expect(unsupported?.message).not.toBe(storage?.message)
    expect(isNonRetryableStreamFailure(unsupported)).toBe(true)
  })

  it('classifies storage failures as network-storage-untrusted and redacts raw diagnostics', () => {
    const wrapped = classifyNetworkFailure(new StreamFailureError({
      stage: 'proxy',
      code: 'network-storage-untrusted',
      message: 'untrusted https://private.invalid/?token=PRIVATE Cookie=PRIVATE',
      detail: { raw: 'Cookie=PRIVATE' },
    }), 'proxy')
    expect(wrapped).toMatchObject({ stage: 'proxy', code: 'network-storage-untrusted', nonRetryable: true })
    expect(isNonRetryableStreamFailure(wrapped)).toBe(true)
    expect(JSON.stringify(wrapped)).not.toMatch(/PRIVATE|private\.invalid|Cookie|raw/)
    expect(classifyNetworkFailure(new StreamFailureError(wrapped), 'connect')).toMatchObject({
      stage: 'proxy', code: 'network-storage-untrusted', nonRetryable: true,
    })
  })

  it('recovers nested storage failures through generic wrappers without relabeling them as proxy type errors', () => {
    const plain = classifyNetworkFailure({ code: 'network-storage-untrusted', message: 'Cookie=PRIVATE https://private.invalid' }, 'proxy')
    expect(plain).toMatchObject({ stage: 'proxy', code: 'network-storage-untrusted', nonRetryable: true })
    expect(JSON.stringify(plain)).not.toMatch(/PRIVATE|private\.invalid|Cookie/)

    const nested = classifyNetworkFailure({
      code: 'upstream-failed',
      cause: { code: 'network-storage-untrusted', stderr: 'https://private.invalid/sig/SECRET_PATH_TOKEN' },
    }, 'connect')
    expect(nested).toMatchObject({ stage: 'proxy', code: 'network-storage-untrusted', nonRetryable: true })
    expect(isNonRetryableStreamFailure(nested)).toBe(true)
    expect(JSON.stringify(nested)).not.toMatch(/SECRET_PATH_TOKEN|stderr/)
  })

  it.each([
    ['restricted', 'cookies-invalidated', 'YouTube 登录状态已失效'],
    ['restricted', 'bot-check', '机器人'],
    ['restricted', 'sign-in', '登录'],
    ['restricted', 'members-only', '会员'],
    ['restricted', 'age-restricted', '年龄'],
    ['restricted', 'geo-restricted', '地区'],
    ['restricted', 'private', '未公开'],
    ['restricted', 'room-banned', '封禁'],
  ])('preserves deterministic refusal code %s and reason %s as non-retryable without leaking raw text', (code, reason, expectedMessage) => {
    const wrapped = new StreamFailureError({
      stage: 'resolve',
      code,
      reason,
      message: 'untrusted https://private.invalid/?sig=PRIVATE Cookie=PRIVATE',
      detail: { raw: 'Cookie=PRIVATE' },
    })
    const classified = classifyNetworkFailure(wrapped, 'resolve')
    expect(classified).toMatchObject({
      stage: 'resolve',
      code,
      reason,
      nonRetryable: true,
    })
    expect(classified.message).toContain(expectedMessage)
    expect(classified.message).not.toMatch(/PRIVATE|private\.invalid|Cookie/)
    expect(JSON.stringify(classified.detail)).not.toContain('PRIVATE')
    expect(isNonRetryableStreamFailure(classified)).toBe(true)
    // Re-classifying through another StreamFailureError stays idempotent.
    expect(classifyNetworkFailure(new StreamFailureError(classified), 'playback-not-ready')).toMatchObject({
      stage: 'resolve',
      code,
      reason,
      nonRetryable: true,
    })
  })

  it.each(['not-live', 'room-not-found', 'login-required', 'restricted'])('preserves refusal code %s as non-retryable even without a sub-reason', code => {
    const classified = classifyNetworkFailure(new StreamFailureError({ stage: 'resolve', code, message: 'raw untrusted' }), 'resolve')
    expect(classified).toMatchObject({ stage: 'resolve', code, nonRetryable: true })
    expect(isNonRetryableStreamFailure(classified)).toBe(true)
  })

  it('recovers whitelisted detail.reason on restricted failures and rejects untrusted reasons', () => {
    const banned = classifyNetworkFailure(new StreamFailureError({
      stage: 'resolve',
      code: 'restricted',
      message: 'raw',
      detail: { code: 'restricted', reason: 'room-banned' },
    }), 'resolve')
    expect(banned).toMatchObject({ stage: 'resolve', code: 'restricted', reason: 'room-banned', nonRetryable: true })

    const spoofed = classifyNetworkFailure(new StreamFailureError({
      stage: 'resolve',
      code: 'restricted',
      reason: 'PRIVATE https://evil.invalid/?token=SECRET',
      message: 'raw',
    }), 'resolve')
    expect(spoofed.reason).toBeUndefined()
    expect(spoofed).toMatchObject({ stage: 'resolve', code: 'restricted', nonRetryable: true })
    expect(JSON.stringify(spoofed.message)).not.toContain('PRIVATE')
  })

  it('keeps platform refusals out of streamFailureForCode/streamFailureHint and keeps transient errors retryable', () => {
    for (const token of ['not-live', 'login-required', 'restricted', 'cookies-invalidated', 'bot-check', 'room-banned']) {
      expect(streamFailureForCode(token)).toBeUndefined()
      expect(streamFailureHint(token)).toBeUndefined()
    }
    for (const transient of [
      classifyNetworkFailure({ status: 403 }),
      classifyNetworkFailure({ status: 404 }),
      classifyNetworkFailure({ status: 503 }),
      classifyNetworkFailure({ code: 'ETIMEDOUT' }),
      classifyNetworkFailure(undefined, 'resolve'),
      classifyNetworkFailure(undefined, 'stall'),
      classifyNetworkFailure(undefined, 'connect'),
    ]) {
      expect(transient.nonRetryable).toBeUndefined()
      expect(isNonRetryableStreamFailure(transient)).toBe(false)
    }
    expect(isNonRetryableStreamFailure(classifyNetworkFailure(new StreamFailureError({
      stage: 'proxy', code: 'socks4-unsupported', message: 'raw',
    }), 'proxy'))).toBe(true)
  })

  it('strips raw stderr, upstream text, and path-embedded URL tokens from platform refusal detail while recovering YouTube nested detail.code', () => {
    // Matches the real yt-dlp -> youtube.ts -> sanitizedFailure -> acquisition.ts wrapper shape.
    const wrapped = new StreamFailureError({
      stage: 'resolve',
      code: 'restricted',
      message: 'YouTube 触发了人机验证 https://rr1.googlevideo.com/sig/SECRET_PATH_TOKEN/videoplayback',
      detail: {
        code: 'bot-check',
        message: 'Sign in to confirm you are not a bot https://rr1.googlevideo.com/sig/SECRET_PATH_TOKEN/videoplayback',
        detail: {
          exitCode: 1,
          stderr: 'ERROR: [youtube] Sign in to confirm you are not a bot. https://rr1.googlevideo.com/sig/SECRET_PATH_TOKEN/videoplayback Cookie=PRIVATE_COOKIE',
          raw: 'https://cdn.example/path/SECRET_PATH_TOKEN/live.m3u8',
        },
      },
    })
    const classified = classifyNetworkFailure(wrapped, 'resolve')
    expect(classified).toMatchObject({
      stage: 'resolve',
      code: 'restricted',
      reason: 'bot-check',
      nonRetryable: true,
      detail: {
        code: 'bot-check',
        reason: 'bot-check',
        exitCode: 1,
      },
    })
    expect(classified.message).toContain('机器人')
    const serialized = JSON.stringify(classified)
    expect(serialized).not.toContain('SECRET_PATH_TOKEN')
    expect(serialized).not.toContain('PRIVATE_COOKIE')
    expect(serialized).not.toContain('googlevideo.com')
    expect(serialized).not.toContain('stderr')
    expect(classified.detail).not.toHaveProperty('stderr')
    expect(classified.detail).not.toHaveProperty('message')
    expect(classified.detail).not.toHaveProperty('raw')
  })

  it('sanitizes all deterministic non-retryable failures and prioritizes structured refusals over TLS wording or outer upstream-failed', () => {
    const socks4 = classifyNetworkFailure(new StreamFailureError({
      stage: 'proxy',
      code: 'socks4-unsupported',
      message: 'raw https://proxy.invalid/path/SECRET_PATH_TOKEN',
      detail: {
        code: 'socks4-unsupported',
        stderr: 'SOCKS4 https://rr1.googlevideo.com/sig/SECRET_PATH_TOKEN',
        raw: 'Cookie=PRIVATE_COOKIE',
      },
    }), 'proxy')
    expect(socks4).toMatchObject({ stage: 'proxy', code: 'socks4-unsupported', nonRetryable: true, detail: { code: 'socks4-unsupported' } })
    expect(JSON.stringify(socks4)).not.toMatch(/SECRET_PATH_TOKEN|PRIVATE_COOKIE|stderr|raw/)

    const wrappedInTlsText = classifyNetworkFailure({
      message: 'certificate check failed during resolve',
      cause: {
        code: 'restricted',
        detail: {
          code: 'bot-check',
          stderr: 'https://rr1.googlevideo.com/sig/SECRET_PATH_TOKEN',
        },
      },
    }, 'resolve')
    expect(wrappedInTlsText).toMatchObject({ stage: 'resolve', code: 'restricted', reason: 'bot-check', nonRetryable: true })
    expect(JSON.stringify(wrappedInTlsText)).not.toMatch(/SECRET_PATH_TOKEN|stderr/)

    const wrappedInUpstreamFailed = classifyNetworkFailure({
      code: 'upstream-failed',
      cause: {
        code: 'socks4-unsupported',
        stderr: 'https://proxy.invalid/sig/SECRET_PATH_TOKEN',
      },
    }, 'connect')
    expect(wrappedInUpstreamFailed).toMatchObject({ stage: 'proxy', code: 'socks4-unsupported', nonRetryable: true })
    expect(JSON.stringify(wrappedInUpstreamFailed)).not.toMatch(/SECRET_PATH_TOKEN|stderr/)

    const nestedSubReason = classifyNetworkFailure({
      code: 'restricted',
      cause: { code: 'bot-check' },
    }, 'resolve')
    expect(nestedSubReason).toMatchObject({ stage: 'resolve', code: 'restricted', reason: 'bot-check', nonRetryable: true })

    // Generic wrappers (`StreamFailureError` or plain objects with `upstream-failed`) must not mask
    // nested structured refusals in `detail` or bypass refusal detail sanitization.
    const streamWrappedUpstream = classifyNetworkFailure(new StreamFailureError({
      stage: 'resolve',
      code: 'upstream-failed',
      message: 'raw https://rr1.googlevideo.com/sig/SECRET_PATH_TOKEN',
      detail: {
        code: 'cookies-invalidated',
        stderr: 'https://rr1.googlevideo.com/sig/SECRET_PATH_TOKEN Cookie=PRIVATE_COOKIE',
      },
    }), 'resolve')
    expect(streamWrappedUpstream).toMatchObject({
      stage: 'resolve',
      code: 'cookies-invalidated',
      reason: 'cookies-invalidated',
      nonRetryable: true,
    })
    expect(JSON.stringify(streamWrappedUpstream)).not.toMatch(/SECRET_PATH_TOKEN|PRIVATE_COOKIE|stderr/)

    const plainWrappedUpstream = classifyNetworkFailure({
      code: 'upstream-failed',
      detail: {
        code: 'cookies-invalidated',
        stderr: 'https://rr1.googlevideo.com/sig/SECRET_PATH_TOKEN',
      },
    }, 'connect')
    expect(plainWrappedUpstream).toMatchObject({
      stage: 'resolve',
      code: 'cookies-invalidated',
      reason: 'cookies-invalidated',
      nonRetryable: true,
    })
    expect(JSON.stringify(plainWrappedUpstream)).not.toMatch(/SECRET_PATH_TOKEN|stderr/)

    // Generic `restricted` in `failure` must not short-circuit a specific `bot-check` in `cause`.
    const genericFailureWithSpecificCause = classifyNetworkFailure({
      failure: { stage: 'resolve', code: 'restricted', message: 'raw' },
      cause: { code: 'bot-check', stderr: 'https://rr1.googlevideo.com/sig/SECRET_PATH_TOKEN' },
    }, 'resolve')
    expect(genericFailureWithSpecificCause).toMatchObject({
      stage: 'resolve',
      code: 'restricted',
      reason: 'bot-check',
      nonRetryable: true,
    })
    expect(JSON.stringify(genericFailureWithSpecificCause)).not.toMatch(/SECRET_PATH_TOKEN|stderr/)

    // Nested numeric platform error code (-101) must take precedence over outer wrapper string ('login-required').
    const wrappedNumeric = classifyNetworkFailure(new StreamFailureError({
      stage: 'resolve',
      code: 'login-required',
      message: '平台要求登录',
      detail: { code: -101, message: '账号未登录 https://api.live.bilibili.com/sig/SECRET_TOKEN' },
    }), 'resolve')
    expect(wrappedNumeric).toMatchObject({
      stage: 'resolve',
      code: 'login-required',
      nonRetryable: true,
      detail: { code: -101 },
    })
    expect(JSON.stringify(wrappedNumeric)).not.toMatch(/SECRET_TOKEN|账号未登录/)
  })

  it('recognizes RTMP failure codes and hints, marks rtmp-encrypted-unsupported non-retryable, and keeps HTTP tls-certificate retryable', () => {
    for (const code of [
      'rtmp-encrypted-unsupported',
      'rtmp-handshake-failed',
      'rtmp-rejected',
      'rtmp-stream-not-found',
      'rtmp-protocol-error',
      'redirect-limit',
    ]) {
      expect(streamFailureForCode(code)).toMatchObject({ code })
      expect(streamFailureHint(code)).toBeTruthy()
    }
    const rtmpe = classifyNetworkFailure(new StreamFailureError({
      stage: 'connect',
      code: 'rtmp-encrypted-unsupported',
      message: 'raw rtmpe://secret.example/live/KEY',
    }), 'connect')
    expect(rtmpe).toMatchObject({ code: 'rtmp-encrypted-unsupported', nonRetryable: true })
    expect(isNonRetryableStreamFailure(rtmpe)).toBe(true)
    expect(JSON.stringify(rtmpe)).not.toContain('KEY')

    // Global HTTP/TLS certificate error remains retryable outside RTMP-specific buffer checks.
    const tls = classifyNetworkFailure({ cause: { code: 'CERT_HAS_EXPIRED' } }, 'connect')
    expect(tls.code).toBe('tls-certificate')
    expect(isNonRetryableStreamFailure(tls)).toBe(false)
  })
})
