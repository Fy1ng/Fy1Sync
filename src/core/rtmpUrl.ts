/**
 * Strict parsing, authority normalization, and validation for RTMP / RTMPS direct live stream URLs.
 *
 * Non-special URL schemes do not receive WHATWG authority normalization or an
 * `origin` string from `new URL()`. Authority hostnames are validated via a
 * portless shadow special-scheme URL while ports and default-port omission are
 * enforced explicitly using RTMP(S) defaults (`1935` / `443`), never HTTP's `:80`.
 */

import { MAX_MEDIA_INPUT_LENGTH } from './mediaInput'

export type RtmpProtocol = 'rtmp:' | 'rtmps:'

export interface ParsedRtmpAuthority {
  protocol: RtmpProtocol
  /** Lowercased normalized hostname (IPv6 keeps brackets, matching `URL.hostname`). */
  hostname: string
  /** Hostname without IPv6 brackets, suitable for DNS/TCP/TLS SNI. */
  bareHost: string
  /** Effective TCP port (defaults to 1935 for rtmp and 443 for rtmps). */
  port: number
  /** Explicit port string from the input, or empty when omitted. */
  explicitPort: string
  /** Normalized `hostname` or `hostname:explicitPort`. */
  host: string
  /** Host portion of `origin` (`hostname` if default port, else `hostname:port`). */
  originHost: string
  /** Canonical origin (`rtmp://host[:port]` or `rtmps://host[:port]`, omitting default port 1935/443). */
  origin: string
  /** True when the raw authority carried explicit userinfo (`user[:pass]@`). */
  hasCredentials: boolean
}

export interface ParsedRtmpUrl extends ParsedRtmpAuthority {
  /** RTMP application path sent in `connect.app`. */
  app: string
  /** Stream name (including query parameters) sent in `play`. */
  playpath: string
  /** Target connection URL sent in `connect.tcUrl`. */
  tcUrl: string
  /** Normalized RTMP URL preserving explicit port if provided, without fragment. */
  href: string
  /** Canonical RTMP URL omitting default port (`1935`/`443`), suitable for loop/equality checks. */
  canonicalHref: string
}

export type RtmpUrlFailureReason = 'bad-scheme' | 'invalid-url' | 'missing-stream'

export type RtmpUrlParseResult =
  | { ok: true; url: ParsedRtmpUrl }
  | { ok: false; reason: RtmpUrlFailureReason; message: string }

export interface ParseRtmpAuthorityOptions {
  /** Allow stripping `user[:pass]@` when extracting authority for safe display/redaction. */
  allowCredentials?: boolean
  /** Require `/`, `?`, or `#` after authority so truncated `rtmp://user:secret` strings are rejected. */
  requireTerminator?: boolean
}

const DEFAULT_PORTS: Record<RtmpProtocol, number> = {
  'rtmp:': 1935,
  'rtmps:': 443,
}

const CONTROL_CHARS = /[\x00-\x1f\x7f]/
const CONTROL_OR_SPACE = /[\x00-\x20\x7f]/

export function isRtmpScheme(raw: string): boolean {
  return /^rtmps?:\/\//iu.test(raw.trim())
}

export function isRtmpUrl(raw: string): boolean {
  return parseRtmpUrl(raw).ok
}

export function rtmpDefaultPort(protocol: RtmpProtocol): number {
  return DEFAULT_PORTS[protocol]
}

/**
 * Parse and normalize an RTMP/RTMPS authority without relying on shadow-URL port rules.
 * Returns `null` if scheme, host, or explicit port is invalid (or disallowed by options).
 */
export function parseRtmpAuthority(raw: string, options: ParseRtmpAuthorityOptions = {}): ParsedRtmpAuthority | null {
  const trimmed = raw.trim()
  const schemeMatch = /^(rtmps?):\/\//iu.exec(trimmed)
  if (!schemeMatch) return null
  const protocol = `${schemeMatch[1]!.toLowerCase()}:` as RtmpProtocol
  const start = schemeMatch[0].length

  let end = trimmed.length
  for (let i = start; i < trimmed.length; i++) {
    const ch = trimmed[i]
    if (ch === '/' || ch === '?' || ch === '#') {
      end = i
      break
    }
  }
  const terminated = end < trimmed.length
  if (options.requireTerminator && !terminated) return null

  const authorityPart = trimmed.slice(start, end)
  if (!authorityPart || CONTROL_OR_SPACE.test(authorityPart) || authorityPart.includes('\\')) return null

  let hasCredentials = false
  let hostPort = authorityPart
  const lastAt = authorityPart.lastIndexOf('@')
  if (lastAt !== -1) {
    hasCredentials = true
    if (!options.allowCredentials) return null
    hostPort = authorityPart.slice(lastAt + 1)
  }
  if (!hostPort || hostPort.includes('@')) return null

  let rawHost = ''
  let rawPort = ''
  if (hostPort.startsWith('[')) {
    const close = hostPort.indexOf(']')
    if (close === -1) return null
    rawHost = hostPort.slice(0, close + 1)
    const rest = hostPort.slice(close + 1)
    if (rest.length > 0) {
      if (!rest.startsWith(':') || rest.length === 1) return null
      rawPort = rest.slice(1)
    }
  } else {
    const colon = hostPort.indexOf(':')
    if (colon === -1) {
      rawHost = hostPort
    } else {
      if (hostPort.indexOf(':', colon + 1) !== -1) return null
      rawHost = hostPort.slice(0, colon)
      rawPort = hostPort.slice(colon + 1)
      if (!rawPort) return null
    }
  }
  if (!rawHost) return null

  const defaultPort = DEFAULT_PORTS[protocol]
  let port = defaultPort
  let explicitPort = ''
  if (rawPort) {
    if (!/^\d{1,5}$/.test(rawPort)) return null
    const numericPort = Number(rawPort)
    if (!Number.isSafeInteger(numericPort) || numericPort < 1 || numericPort > 65_535) return null
    port = numericPort
    explicitPort = String(numericPort)
  }

  // Validate and normalize ONLY the hostname via a portless special-scheme URL so
  // WHATWG IPv4/IPv6/IDNA canonicalization applies without HTTP's `:80` default port rule.
  let shadow: URL
  try {
    shadow = new URL(`http://${rawHost}/`)
  } catch {
    return null
  }
  if (!shadow.hostname || shadow.username || shadow.password || shadow.port || shadow.pathname !== '/') {
    return null
  }

  const hostname = shadow.hostname.toLowerCase()
  const bareHost = hostname.replace(/^\[|\]$/g, '')
  if (!bareHost) return null

  const host = explicitPort ? `${hostname}:${explicitPort}` : hostname
  const originHost = port === defaultPort ? hostname : `${hostname}:${port}`
  const origin = `${protocol}//${originHost}`

  return {
    protocol,
    hostname,
    bareHost,
    port,
    explicitPort,
    host,
    originHost,
    origin,
    hasCredentials,
  }
}

export function parseRtmpUrl(raw: string): RtmpUrlParseResult {
  if (CONTROL_CHARS.test(raw)) {
    return { ok: false, reason: 'invalid-url', message: 'RTMP 直播流地址格式无效，请检查是否包含非法控制字符' }
  }
  const input = raw.trim()
  if (!input || input.length > MAX_MEDIA_INPUT_LENGTH || CONTROL_OR_SPACE.test(input)) {
    return { ok: false, reason: 'invalid-url', message: 'RTMP 直播流地址格式无效，请检查是否包含非法字符或空格' }
  }
  if (!/^rtmps?:\/\//iu.test(input)) {
    return { ok: false, reason: 'bad-scheme', message: '仅支持 rtmp:// 或 rtmps:// 直播流地址' }
  }

  let parsed: URL
  try {
    parsed = new URL(input)
  } catch {
    return { ok: false, reason: 'invalid-url', message: 'RTMP 直播流地址无法解析，请检查是否输入完整' }
  }

  if (parsed.protocol !== 'rtmp:' && parsed.protocol !== 'rtmps:') {
    return { ok: false, reason: 'bad-scheme', message: `不支持 ${parsed.protocol} 协议，仅支持 rtmp:// 或 rtmps://` }
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: 'invalid-url', message: 'RTMP 地址不能包含登录凭据' }
  }

  const authority = parseRtmpAuthority(input, { allowCredentials: false, requireTerminator: false })
  if (!authority) {
    const withCreds = parseRtmpAuthority(input, { allowCredentials: true, requireTerminator: false })
    if (withCreds?.hasCredentials) {
      return { ok: false, reason: 'invalid-url', message: 'RTMP 地址不能包含登录凭据' }
    }
    return { ok: false, reason: 'invalid-url', message: 'RTMP 直播流主机名或端口无效' }
  }

  const split = splitRtmpPath(parsed.pathname, parsed.search)
  if (!split) {
    return {
      ok: false,
      reason: 'missing-stream',
      message: 'RTMP 地址缺少应用名或流名称，例如 rtmp://主机/live/流名称',
    }
  }

  const tcUrl = `${authority.protocol}//${authority.host}/${split.app}`
  const href = `${authority.protocol}//${authority.host}${parsed.pathname}${parsed.search}`
  const canonicalHref = `${authority.origin}${parsed.pathname}${parsed.search}`

  return {
    ok: true,
    url: {
      ...authority,
      app: split.app,
      playpath: split.playpath,
      tcUrl,
      href,
      canonicalHref,
    },
  }
}

/**
 * Split RTMP path + query into `app` and `playpath` following FFmpeg / librtmp conventions:
 * - `/live/stream?token=1` -> app=`live`, playpath=`stream?token=1`
 * - `/a/b/c?token=1` -> app=`a/b`, playpath=`c?token=1`
 * - `/live?vhost=example.com/stream` -> app=`live?vhost=example.com`, playpath=`stream`
 */
function splitRtmpPath(pathname: string, search: string): { app: string; playpath: string } | null {
  const pathWithoutLeadingSlash = pathname.replace(/^\/+/, '')
  if (!pathWithoutLeadingSlash) return null

  const firstSlash = pathWithoutLeadingSlash.indexOf('/')
  if (firstSlash === -1) {
    // Support SRS-style app query params like `/live?vhost=example.com/stream`.
    const querySlash = search.indexOf('/')
    if (querySlash === -1) return null
    const app = `${pathWithoutLeadingSlash}${search.slice(0, querySlash)}`
    const playpath = search.slice(querySlash + 1)
    return app && playpath ? { app, playpath } : null
  }

  const segments = pathWithoutLeadingSlash.split('/')
  if (segments.some(segment => segment.length === 0)) {
    // Reject empty app or trailing slash without a stream name (e.g. `/live/`).
    if (segments.length < 2 || !segments[0] || !segments.at(-1)) return null
  }

  if (segments.length === 2) {
    const app = segments[0]!
    const stream = segments[1]!
    if (!app || !stream) return null
    return { app, playpath: `${stream}${search}` }
  }

  // Three or more path segments: first two segments form `app/instance` unless
  // the second segment looks like a typed playpath prefix (e.g. `mp4:stream`).
  const first = segments[0]!
  const second = segments[1]!
  if (!first || !second) return null
  if (second.includes(':')) {
    const playpath = `${segments.slice(1).join('/')}${search}`
    return playpath ? { app: first, playpath } : null
  }
  const rest = segments.slice(2).join('/')
  if (!rest) return null
  return { app: `${first}/${second}`, playpath: `${rest}${search}` }
}
