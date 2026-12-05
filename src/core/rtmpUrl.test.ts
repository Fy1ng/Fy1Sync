import { describe, expect, it } from 'vitest'
import { displayMediaInput } from './mediaInput'
import { redactErrorText } from './errorDetails'
import { isRtmpScheme, isRtmpUrl, parseRtmpAuthority, parseRtmpUrl } from './rtmpUrl'

describe('parseRtmpUrl', () => {
  it('parses standard rtmp and rtmps URLs with default and explicit ports', () => {
    const standard = parseRtmpUrl('rtmp://127.0.0.1/live/stream_key')
    expect(standard).toEqual({
      ok: true,
      url: {
        protocol: 'rtmp:',
        hostname: '127.0.0.1',
        bareHost: '127.0.0.1',
        port: 1935,
        explicitPort: '',
        host: '127.0.0.1',
        originHost: '127.0.0.1',
        origin: 'rtmp://127.0.0.1',
        hasCredentials: false,
        app: 'live',
        playpath: 'stream_key',
        tcUrl: 'rtmp://127.0.0.1/live',
        href: 'rtmp://127.0.0.1/live/stream_key',
        canonicalHref: 'rtmp://127.0.0.1/live/stream_key',
      },
    })

    const explicitDefaultPort = parseRtmpUrl('RTMP://Example.COM:1935/live/main?token=abc#frag')
    expect(explicitDefaultPort).toMatchObject({
      ok: true,
      url: {
        protocol: 'rtmp:',
        hostname: 'example.com',
        port: 1935,
        explicitPort: '1935',
        host: 'example.com:1935',
        originHost: 'example.com',
        origin: 'rtmp://example.com',
        app: 'live',
        playpath: 'main?token=abc',
        tcUrl: 'rtmp://example.com:1935/live',
        href: 'rtmp://example.com:1935/live/main?token=abc',
        canonicalHref: 'rtmp://example.com/live/main?token=abc',
      },
    })

    // Port 80 is NOT RTMP's default port (1935) and MUST be preserved in origin & canonicalHref.
    const port80 = parseRtmpUrl('rtmp://Pull.Example.com:80/live/stream_key')
    expect(port80).toMatchObject({
      ok: true,
      url: {
        protocol: 'rtmp:',
        hostname: 'pull.example.com',
        port: 80,
        explicitPort: '80',
        host: 'pull.example.com:80',
        originHost: 'pull.example.com:80',
        origin: 'rtmp://pull.example.com:80',
        href: 'rtmp://pull.example.com:80/live/stream_key',
        canonicalHref: 'rtmp://pull.example.com:80/live/stream_key',
      },
    })

    const secure = parseRtmpUrl('rtmps://pull.example.com:443/live/room1?auth=xyz')
    expect(secure).toMatchObject({
      ok: true,
      url: {
        protocol: 'rtmps:',
        hostname: 'pull.example.com',
        port: 443,
        explicitPort: '443',
        originHost: 'pull.example.com',
        origin: 'rtmps://pull.example.com',
        app: 'live',
        playpath: 'room1?auth=xyz',
        tcUrl: 'rtmps://pull.example.com:443/live',
        canonicalHref: 'rtmps://pull.example.com/live/room1?auth=xyz',
      },
    })

    const secureCustomPort = parseRtmpUrl('rtmps://192.168.1.20:1936/live/obs')
    expect(secureCustomPort).toMatchObject({
      ok: true,
      url: {
        port: 1936,
        origin: 'rtmps://192.168.1.20:1936',
        tcUrl: 'rtmps://192.168.1.20:1936/live',
      },
    })
  })

  it('supports IPv6 literals, octal IPv4 canonicalization, multi-segment app/instance paths and SRS vhost app queries', () => {
    const ipv6 = parseRtmpUrl('rtmp://[::1]:19350/live/cam1')
    expect(ipv6).toMatchObject({
      ok: true,
      url: {
        hostname: '[::1]',
        bareHost: '::1',
        port: 19350,
        origin: 'rtmp://[::1]:19350',
        app: 'live',
        playpath: 'cam1',
      },
    })

    const octal = parseRtmpUrl('rtmp://0177.0.0.1/live/cam1')
    expect(octal).toMatchObject({
      ok: true,
      url: {
        hostname: '127.0.0.1',
        bareHost: '127.0.0.1',
        origin: 'rtmp://127.0.0.1',
      },
    })

    const nested = parseRtmpUrl('rtmp://cdn.example.com/app/instance/stream?sig=1')
    expect(nested).toMatchObject({
      ok: true,
      url: {
        app: 'app/instance',
        playpath: 'stream?sig=1',
        tcUrl: 'rtmp://cdn.example.com/app/instance',
      },
    })

    const typedPrefix = parseRtmpUrl('rtmp://cdn.example.com/vod/mp4:sample/clip.mp4')
    expect(typedPrefix).toMatchObject({
      ok: true,
      url: {
        app: 'vod',
        playpath: 'mp4:sample/clip.mp4',
      },
    })

    const vhost = parseRtmpUrl('rtmp://1.2.3.4/live?vhost=play.example.com/room1')
    expect(vhost).toMatchObject({
      ok: true,
      url: {
        app: 'live?vhost=play.example.com',
        playpath: 'room1',
        tcUrl: 'rtmp://1.2.3.4/live?vhost=play.example.com',
      },
    })

    const queryWithSlash = parseRtmpUrl('rtmp://1.2.3.4/live/room1?cb=https://example.com/a/b')
    expect(queryWithSlash).toMatchObject({
      ok: true,
      url: {
        app: 'live',
        playpath: 'room1?cb=https://example.com/a/b',
      },
    })
  })

  it.each([
    ['', 'invalid-url'],
    ['https://example.com/live.flv', 'bad-scheme'],
    ['rtmpe://example.com/live/key', 'bad-scheme'],
    ['rtmp://user:pass@127.0.0.1/live/key', 'invalid-url'],
    ['rtmp:///live/key', 'invalid-url'],
    ['rtmp://127.0.0.1:/live/key', 'invalid-url'],
    ['rtmp://127.0.0.1:0/live/key', 'invalid-url'],
    ['rtmp://127.0.0.1:70000/live/key', 'invalid-url'],
    ['rtmp://127.0.0.1', 'missing-stream'],
    ['rtmp://127.0.0.1/', 'missing-stream'],
    ['rtmp://127.0.0.1/live', 'missing-stream'],
    ['rtmp://127.0.0.1/live/', 'missing-stream'],
    ['rtmp://127.0.0.1/live/stream with space', 'invalid-url'],
    ['rtmp://127.0.0.1/live/stream\n', 'invalid-url'],
    ['\nrtmp://127.0.0.1/live/stream', 'invalid-url'],
    ['rtmp://127.0.0.1\\@evil.example/live/stream', 'invalid-url'],
  ] as const)('rejects invalid input %s with %s', (input, reason) => {
    expect(parseRtmpUrl(input)).toMatchObject({ ok: false, reason })
    expect(isRtmpUrl(input)).toBe(false)
  })

  it('recognizes rtmp/rtmps schemes cleanly', () => {
    expect(isRtmpScheme('rtmp://127.0.0.1/live/a')).toBe(true)
    expect(isRtmpScheme('  RTMPS://example.com/live/a ')).toBe(true)
    expect(isRtmpScheme('https://example.com/live.flv')).toBe(false)
    expect(isRtmpScheme('rtmpe://example.com/live/a')).toBe(false)
  })

  it('redacts RTMP URLs idempotently in displayMediaInput and redactErrorText without leaking secrets or dropping :80', () => {
    expect(displayMediaInput('rtmp://Pull.Example.com:80/live/STREAM_KEY?sig=1')).toBe('rtmp://pull.example.com:80/')
    expect(displayMediaInput('rtmp://pull.example.com:80/')).toBe('rtmp://pull.example.com:80/')
    expect(displayMediaInput('rtmp://pull.example.com:1935/live/STREAM_KEY')).toBe('rtmp://pull.example.com/')
    expect(displayMediaInput('rtmps://pull.example.com:443/live/STREAM_KEY')).toBe('rtmps://pull.example.com/')
    expect(displayMediaInput('rtmp://alice:SECRET@pull.example.com:80/live/STREAM_KEY')).toBe('rtmp://pull.example.com:80/')
    // Truncated credential-bearing strings without authority terminator must never echo credentials.
    expect(displayMediaInput('rtmp://alice:REVIEW_SECRET')).toBe('rtmp://')
    expect(displayMediaInput('rtmp://alice:12345')).toBe('rtmp://')
    expect(displayMediaInput('rtmps://alice:12345')).toBe('rtmps://')
    expect(parseRtmpAuthority('rtmp://alice:12345', { allowCredentials: true, requireTerminator: true })).toBeNull()

    const redacted = redactErrorText("failed to dial rtmp://pull.example.com:80/live/my'key\"with space?token=TOP_SECRET")
    expect(redacted).toBe('failed to dial rtmp://pull.example.com:80/ [redacted]')
    expect(redactErrorText(redacted)).toBe(redacted)
    expect(redacted).not.toMatch(/my|key|TOP_SECRET/)

    const truncatedCredError = redactErrorText('bad url: rtmp://alice:REVIEW_SECRET\nnext line ok')
    expect(truncatedCredError).toBe('bad url: [invalid RTMP URL omitted]\nnext line ok')
    expect(truncatedCredError).not.toContain('REVIEW_SECRET')
    expect(redactErrorText('bad url: rtmp://alice:12345')).toBe('bad url: [invalid RTMP URL omitted]')
  })
})
