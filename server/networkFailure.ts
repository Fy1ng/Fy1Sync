import { diagnosticDetails } from './errorDetails'
import type { ErrorDetails } from '../src/core/errorDetails'

export type StreamFailureStage = 'resolve' | 'proxy' | 'connect' | 'http' | 'stall' | 'playback-not-ready'
export type StreamFailureSource = 'page' | 'media'

/** Public messages stay fixed; original diagnostics are bounded and redacted. */
export interface StreamFailure {
  stage: StreamFailureStage
  code: string
  message: string
  /** Optional structured platform refusal sub-reason (e.g. 'cookies-invalidated', 'bot-check', 'room-banned'). */
  reason?: string
  status?: number
  /** Distinguishes room-page/API HTTP errors from media CDN playback errors. */
  source?: StreamFailureSource
  /** True when automatic retry without user intervention will not self-heal. */
  nonRetryable?: boolean
  detail?: ErrorDetails
}

export class StreamFailureError extends Error {
  constructor(readonly failure: StreamFailure) {
    super(failure.message)
    this.name = 'StreamFailureError'
  }
}

const FIXED_FAILURES: Record<string, { stage: StreamFailureStage; message: string }> = {
  'media-network-boundary': { stage: 'resolve', message: '播放列表或跳转尝试访问未授权的本机或局域网来源' },
  'dns-failed': { stage: 'connect', message: '域名解析失败' },
  'connection-refused': { stage: 'connect', message: '网络连接被拒绝' },
  'connection-timeout': { stage: 'connect', message: '网络连接超时' },
  'connection-failed': { stage: 'connect', message: '网络连接失败' },
  'tls-certificate': { stage: 'connect', message: '服务器证书校验失败' },
  'tls-failed': { stage: 'connect', message: 'TLS 握手失败或连接被中断' },
  'proxy-resolution-failed': { stage: 'proxy', message: '无法读取系统代理设置' },
  'proxy-unreachable': { stage: 'proxy', message: '无法连接取流代理' },
  'proxy-rejected': { stage: 'proxy', message: '代理拒绝连接或认证失败' },
  'proxy-failed': { stage: 'proxy', message: '取流代理连接失败' },
  'socks4-unsupported': { stage: 'proxy', message: '当前不支持系统代理的 SOCKS4 类型，请改用 SOCKS5 或 HTTP' },
  'proxy-type-unsupported': { stage: 'proxy', message: '系统代理类型或地址不受支持，请检查代理设置' },
  'network-credentials-unavailable': { stage: 'proxy', message: '已保存的网络凭据当前无法解密，请在网络设置中重新填写或清除' },
  'source-resolve-failed': { stage: 'resolve', message: '无法获取直播地址' },
  'youtube-fallback-exhausted': { stage: 'resolve', message: 'YouTube 省流与兼容直播流均不可用，请切换画质或稍后重试' },
  'huya-no-untried-cdn': { stage: 'resolve', message: '虎牙当前画质暂无其他可用线路' },
  'http-failed': { stage: 'http', message: '媒体服务器请求失败' },
  'upstream-request-failed': { stage: 'connect', message: '媒体服务器请求失败，请稍后重试' },
  'redirect-limit': { stage: 'http', message: '服务器重定向次数过多，请稍后重试' },
  'media-format-invalid': { stage: 'playback-not-ready', message: '媒体格式无效或返回的内容不是可播放视频' },
  'media-codec-unsupported': { stage: 'playback-not-ready', message: '当前媒体编码不受支持，请切换画质或片源' },
  'first-video-timeout': { stage: 'playback-not-ready', message: '等待直播画面超时' },
  'playback-not-ready': { stage: 'playback-not-ready', message: '直播画面尚未就绪' },
  'buffer-failed': { stage: 'playback-not-ready', message: '媒体缓冲失败，请重新载入片源' },
  'upstream-stalled': { stage: 'stall', message: '直播数据暂未更新，正在重试' },
  'policy-rejected': { stage: 'resolve', message: '媒体地址被应用的安全策略拒绝' },
  'invalid-url': { stage: 'resolve', message: '媒体地址格式无效' },
  'bad-scheme': { stage: 'resolve', message: '媒体地址协议不受支持，仅支持 HTTP/HTTPS 或 RTMP/RTMPS' },
  'bad-port': { stage: 'resolve', message: '媒体地址端口未获允许' },
  'host-not-allowed': { stage: 'resolve', message: '媒体域名未获允许' },
  'credentials-cross-origin': { stage: 'resolve', message: '请求被安全策略拒绝，平台登录信息不能发送到其他来源' },
  'rtmp-handshake-failed': { stage: 'connect', message: 'RTMP 握手失败，请确认流地址与协议正确' },
  'rtmp-encrypted-unsupported': { stage: 'connect', message: '暂不支持加密 RTMPE 协议，请使用 RTMP 或 RTMPS' },
  'rtmp-rejected': { stage: 'connect', message: 'RTMP 服务器拒绝连接，请检查流地址或鉴权参数' },
  'rtmp-stream-not-found': { stage: 'resolve', message: '未找到该 RTMP 直播流或主播尚未开播' },
  'rtmp-protocol-error': { stage: 'connect', message: 'RTMP 协议数据异常，请检查服务器兼容性' },
}

/**
 * Deterministic platform/business refusals that require user intervention (re-login,
 * proxy region switch, room status check) rather than endless automatic reconnects.
 * Kept distinct from `FIXED_FAILURES` so `streamFailureForCode` / `streamFailureHint`
 * keep handling transport failures without altering platform-specific sanitization or hints.
 */
const STREAM_REFUSAL_CODES: Record<string, { stage: StreamFailureStage; message: string }> = {
  'not-live': { stage: 'resolve', message: '直播当前未开始或已结束' },
  'room-not-found': { stage: 'resolve', message: '未找到该直播间' },
  'login-required': { stage: 'resolve', message: '平台要求登录或登录信息已失效' },
  restricted: { stage: 'resolve', message: '平台限制了此媒体的访问' },
}

const STREAM_REFUSAL_REASONS: Record<string, { message: string }> = {
  'cookies-invalidated': { message: 'YouTube 登录状态已失效，请重新登录' },
  'bot-check': { message: 'YouTube 要求验证不是机器人，当前网络暂时不能观看' },
  'sign-in': { message: '平台要求登录后才能观看此直播' },
  'members-only': { message: '此直播仅限频道会员观看' },
  'age-restricted': { message: '此直播有年龄限制' },
  'geo-restricted': { message: '此直播在当前网络所在的地区不可观看' },
  private: { message: '此直播未公开，无法观看' },
  'room-banned': { message: '直播间正在整改或已被封禁' },
}

const NON_RETRYABLE_FIXED_CODES = new Set([
  'socks4-unsupported',
  'proxy-type-unsupported',
  'network-credentials-unavailable',
  'rtmp-encrypted-unsupported',
  'youtube-fallback-exhausted',
])

function refusalReasonFor(value: unknown): string | undefined {
  return typeof value === 'string' && Object.hasOwn(STREAM_REFUSAL_REASONS, value) ? value : undefined
}

function streamRefusalFor(code: unknown, reason?: unknown): StreamFailure | undefined {
  const safeReason = refusalReasonFor(reason)
  if (typeof code === 'string') {
    if (Object.hasOwn(STREAM_REFUSAL_CODES, code)) {
      const base = STREAM_REFUSAL_CODES[code]!
      return {
        stage: base.stage,
        code,
        ...(safeReason ? { reason: safeReason } : {}),
        message: safeReason ? STREAM_REFUSAL_REASONS[safeReason]!.message : base.message,
        nonRetryable: true,
      }
    }
    const codeAsReason = refusalReasonFor(code)
    if (codeAsReason) {
      const resolvedReason = safeReason ?? codeAsReason
      return {
        stage: 'resolve',
        code: codeAsReason,
        reason: resolvedReason,
        message: STREAM_REFUSAL_REASONS[resolvedReason]!.message,
        nonRetryable: true,
      }
    }
  }
  if (safeReason) {
    return {
      stage: 'resolve',
      code: 'restricted',
      reason: safeReason,
      message: STREAM_REFUSAL_REASONS[safeReason]!.message,
      nonRetryable: true,
    }
  }
  return undefined
}

function isPlatformRefusalFailure(failure: StreamFailure | undefined): boolean {
  if (!failure) return false
  return Object.hasOwn(STREAM_REFUSAL_CODES, failure.code)
    || Object.hasOwn(STREAM_REFUSAL_REASONS, failure.code)
    || (typeof failure.reason === 'string' && Object.hasOwn(STREAM_REFUSAL_REASONS, failure.reason))
}

function extractStructuredRefusal(node: unknown, depth = 0): StreamFailure | undefined {
  if (!node || typeof node !== 'object' || Array.isArray(node) || depth > 6) return undefined
  const obj = node as Record<string, unknown>
  const source = obj.source === 'page' || obj.source === 'media' ? obj.source : undefined

  let direct: StreamFailure | undefined
  if (obj.name === 'ProxyError') {
    const proxyFailure = streamFailureForCode(obj.reason)
    if (proxyFailure && isNonRetryableStreamFailure(proxyFailure)) {
      direct = { ...proxyFailure, nonRetryable: true }
    }
  }
  if (!direct) {
    const code = typeof obj.code === 'string' ? obj.code : ''
    const refusal = streamRefusalFor(code, obj.reason)
    if (refusal) {
      direct = source ? { ...refusal, source } : refusal
    } else {
      const known = streamFailureForCode(code)
      if (known && isNonRetryableStreamFailure(known)) {
        direct = { ...known, ...(source ? { source } : {}), nonRetryable: true }
      }
    }
  }

  const isSpecific = (candidate: StreamFailure | undefined): boolean =>
    candidate !== undefined && (candidate.reason !== undefined || candidate.code !== 'restricted')

  // Return immediately once a concrete refusal (specific reason or non-generic code) is found.
  if (isSpecific(direct)) return direct

  // Scan bounded structured children (`failure`, `detail`, `cause`) without letting a generic
  // `restricted` in one branch short-circuit a specific sub-reason in another branch.
  let nested: StreamFailure | undefined
  for (const child of [obj.failure, obj.detail, obj.cause]) {
    const candidate = extractStructuredRefusal(child, depth + 1)
    if (!candidate) continue
    if (!nested) nested = candidate
    else if (!isSpecific(nested) && isSpecific(candidate)) {
      const refinedReason = candidate.reason ?? refusalReasonFor(candidate.code)
      nested = nested.code === 'restricted' && refinedReason
        ? streamRefusalFor('restricted', refinedReason)!
        : candidate
    }
    if (isSpecific(nested)) break
  }
  if (direct && nested) {
    const refinedReason = nested.reason ?? refusalReasonFor(nested.code)
    if (refinedReason) {
      const combined = streamRefusalFor(direct.code, refinedReason)!
      return source ? { ...combined, source } : combined
    }
    return direct
  }
  return nested ?? direct
}

/**
 * Strip raw `stderr`, freeform upstream text, and URLs (including path-embedded signatures)
 * from deterministic non-retryable failure diagnostics before they cross into BufferState / IPC.
 * Retain only whitelisted refusal codes/reasons and bounded numeric status/exit/platform codes.
 */
export function sanitizeRefusalDetail(failure: StreamFailure, rawDetail: unknown): ErrorDetails | undefined {
  const safe: ErrorDetails = {}
  const inspect = (node: unknown, depth: number) => {
    if (!node || typeof node !== 'object' || Array.isArray(node) || depth > 8) return
    const obj = node as Record<string, unknown>
    if (typeof obj.code === 'number' && Number.isSafeInteger(obj.code)) {
      if (typeof safe.code !== 'number') safe.code = obj.code
    } else if (safe.code === undefined || safe.code === 'restricted') {
      if (typeof obj.code === 'string' && (
        Object.hasOwn(STREAM_REFUSAL_REASONS, obj.code)
        || NON_RETRYABLE_FIXED_CODES.has(obj.code)
        || (safe.code === undefined && Object.hasOwn(STREAM_REFUSAL_CODES, obj.code))
      )) {
        safe.code = obj.code
      }
    }
    if (safe.reason === undefined) {
      const reason = refusalReasonFor(obj.reason)
      if (reason) safe.reason = reason
    }
    if (safe.status === undefined) {
      const status = obj.statusCode ?? obj.status
      if (typeof status === 'number' && Number.isSafeInteger(status) && status >= 100 && status <= 599) safe.status = status
    }
    if (safe.exitCode === undefined && typeof obj.exitCode === 'number' && Number.isSafeInteger(obj.exitCode)) {
      safe.exitCode = obj.exitCode
    }
    if (obj.failure !== undefined) inspect(obj.failure, depth + 1)
    if (obj.detail !== undefined) inspect(obj.detail, depth + 1)
    if (obj.cause !== undefined) inspect(obj.cause, depth + 1)
  }
  inspect(rawDetail, 0)
  if (safe.code === undefined) safe.code = failure.reason ?? failure.code
  if (failure.reason && safe.reason === undefined) safe.reason = failure.reason
  if (failure.status !== undefined && safe.status === undefined) safe.status = failure.status
  return Object.keys(safe).length > 0 ? safe : undefined
}

/** True when retrying the exact same stream without user intervention cannot self-heal. */
export function isNonRetryableStreamFailure(failure: StreamFailure | undefined): boolean {
  if (!failure) return false
  if (failure.nonRetryable === true) return true
  if (isPlatformRefusalFailure(failure)) return true
  return NON_RETRYABLE_FIXED_CODES.has(failure.code)
}

/** Rebuild public failures from fixed codes, never from a provider's message or URL. */
export function streamFailureForCode(value: unknown): StreamFailure | undefined {
  if (typeof value !== 'string') return undefined
  if (/^http-[45]\d{2}$/.test(value)) return Number(value.slice(5)) === 407
    ? { code: 'proxy-rejected', ...FIXED_FAILURES['proxy-rejected']! } : httpFailure(Number(value.slice(5)))
  const code = value === 'too-many-redirects' ? 'redirect-limit' : value === 'upstream-failed' ? 'upstream-request-failed'
    : value === 'cross-origin-credentials' ? 'credentials-cross-origin' : value
  const failure = Object.hasOwn(FIXED_FAILURES, code) ? FIXED_FAILURES[code] : undefined
  return failure ? { code, ...failure } : undefined
}

export function streamFailureHint(code: unknown): string | undefined {
  const failure = streamFailureForCode(code)
  if (!failure) return undefined
  if (failure.code === 'media-network-boundary') return '如需播放该本地来源，请直接添加它的媒体地址，授权不会扩展到其他本地服务'
  if (failure.code === 'rtmp-stream-not-found') return '请确认推流端已开始推流，或核对 RTMP 应用名与流名称后重试'
  if (failure.code === 'rtmp-rejected') return '请核对 RTMP 地址中的鉴权参数或服务器访问权限后重试'
  if (failure.code === 'rtmp-encrypted-unsupported') return '请改用未加密的 rtmp:// 或标准 TLS 的 rtmps:// 地址'
  if (failure.code === 'rtmp-handshake-failed' || failure.code === 'rtmp-protocol-error') return '请确认目标服务器支持标准 RTMP/RTMPS 协议后重试'
  if (failure.code === 'socks4-unsupported') return '系统代理被识别为 SOCKS4（Windows 系统代理里的纯 SOCKS 配置通常会按 SOCKS4 返回），请在「设置 > 通用 > 网络」改用自定义代理或切换代理软件为 HTTP／混合端口'
  if (failure.code === 'proxy-type-unsupported') return '请在「设置 > 通用 > 网络」检查代理设置，确认系统未残留失效代理配置，或改用「全部直接连接」／「自定义代理」'
  if (failure.code === 'proxy-resolution-failed') return '请在「设置 > 通用 > 网络」检查系统代理或 PAC 设置，也可直接切换为「全部直接连接」或「自定义代理」'
  if (failure.code === 'proxy-unreachable') return '请在「设置 > 通用 > 网络」检查代理设置；如已关闭代理软件，请确认系统代理未残留失效地址或改用直连'
  if (failure.stage === 'proxy') return '请在「设置 > 通用 > 网络」检查代理设置'
  if (failure.code === 'dns-failed') return '请检查网络与 DNS 设置后重新载入'
  if (failure.code === 'tls-certificate') return '请检查系统时间和网络证书设置；如使用安全软件或代理的 HTTPS 解密，请确认根证书已受信任后重试'
  if (failure.code === 'tls-failed') return 'TLS 握手未完成，常见于网络链路干扰或路由器透明代理未接管 IPv6；可在「设置 > 通用 > 网络 > 高级选项」开启「YouTube 直连强制使用 IPv4」，或切换代理节点后重试'
  if (failure.code === 'connection-timeout') return '连接目标服务器超时，常见于代理异常或路由器透明代理未接管 IPv6；可在「设置 > 通用 > 网络」检查代理设置，或在「高级选项」开启「YouTube 直连强制使用 IPv4」后重试'
  if (failure.code === 'connection-refused') return '目标服务器或本地端口拒绝了连接，请在「设置 > 通用 > 网络」检查代理与网络设置后重试'
  if (failure.code === 'connection-failed') return '网络连接中断或目标不可达；如使用路由器透明代理，可在「设置 > 通用 > 网络 > 高级选项」开启「YouTube 直连强制使用 IPv4」，或切换代理节点后重试'
  if (failure.code === 'http-429') return '当前网络或代理节点请求过于频繁已被限流，请切换代理节点或稍后重试'
  if (failure.code === 'http-403') return '服务器拒绝访问（HTTP 403），可能是代理节点受限、直连 IPv4/IPv6 出口不一致或直播鉴权已失效；请尝试切换节点、在网络设置开启「YouTube 直连强制使用 IPv4」或重新载入'
  if (failure.stage === 'http') return '请确认直播仍在进行，稍后重新载入或切换片源'
  if (failure.code === 'media-format-invalid' || failure.code === 'media-codec-unsupported') return '请切换画质或使用其他可播放片源'
  if (failure.stage === 'connect') return '请检查网络设置后重新载入'
  if (failure.stage === 'playback-not-ready' || failure.stage === 'stall') return '请稍后重新载入，或切换画质和片源'
  if (failure.code === 'source-resolve-failed') return '请检查房间地址和直播状态后重试'
  return '请检查媒体地址和网络设置'
}

export function httpFailure(status: number, detail?: unknown, source?: StreamFailureSource): StreamFailure {
  return {
    stage: 'http',
    code: `http-${status}`,
    message: `服务器返回 HTTP ${status}`,
    status,
    ...(source ? { source } : {}),
    ...(detail === undefined ? {} : { detail: diagnosticDetails(detail) }),
  }
}

/** Inspect diagnostics only for a bounded whitelist. Never forward source text. */
export function classifyFfmpegStderr(text: string): StreamFailure | undefined {
  const failure = classifyFfmpegText(text)
  return failure ? { ...failure, detail: diagnosticDetails({ stderr: text }) } : undefined
}
function classifyFfmpegText(text: string): StreamFailure | undefined {
  if (/proxy.*(?:refus|reject|fail|407)|(?:refus|reject|fail).*proxy|HTTP (?:error )?407|CONNECT tunnel failed|Proxy response \([45]\d{2}\).*HTTP Tunneling|ProxyConnectionError|Cannot connect to proxy/i.test(text)) {
    return { stage: 'proxy', code: 'proxy-rejected', message: '代理拒绝连接或认证失败' }
  }
  const status = /(?:Server returned|HTTP error|HTTP\/\d(?:\.\d)?)[ :]+([45]\d{2})\b/i.exec(text)
  if (status) return Number(status[1]) === 407
    ? { stage: 'proxy', code: 'proxy-rejected', message: '代理拒绝连接或认证失败' } : httpFailure(Number(status[1]), undefined, 'media')
  if (/certificate|cert verify|unable to verify|self[- ]signed|SSLCertVerificationError|CERTIFICATE_VERIFY_FAILED|unable to get local issuer certificate|hostname mismatch|CERT_HAS_EXPIRED|DEPTH_ZERO_SELF_SIGNED_CERT|ERR_TLS_CERT_ALTNAME_INVALID/i.test(text)) {
    return { stage: 'connect', code: 'tls-certificate', message: '服务器证书校验失败' }
  }
  if (/SSLEOFError|UNEXPECTED_EOF_WHILE_READING|SSLZeroReturnError|SSLSyscallError|SSL_ERROR_|TLS|SSL|handshake/i.test(text)) {
    return { stage: 'connect', code: 'tls-failed', message: 'TLS 握手失败或连接被中断' }
  }
  if (/resolve (?:host|hostname)|Failed to resolve|getaddrinfo failed|NameResolutionError|gaierror|Errno 1100[124]|name or service not known|nodename nor servname|host not found|name resolution/i.test(text)) {
    return { stage: 'connect', code: 'dns-failed', message: '域名解析失败' }
  }
  if (/connection refused|ECONNREFUSED|WinError 10061/i.test(text)) {
    return { stage: 'connect', code: 'connection-refused', message: '网络连接被拒绝' }
  }
  if (/ConnectTimeoutError|ReadTimeoutError|WinError 10060|Read timed out|timed? out|timeout/i.test(text)) {
    return { stage: 'connect', code: 'connection-timeout', message: '网络连接超时' }
  }
  if (/network is unreachable|no route to host|connection reset|connection aborted|broken pipe|RemoteDisconnected|ConnectionResetError|ConnectionAbortedError|NewConnectionError|Failed to establish a new connection|Max retries exceeded|ECONNRESET|ECONNABORTED|ENETUNREACH|EHOSTUNREACH|WinError 1005[14]|WinError 10065/i.test(text)) {
    return { stage: 'connect', code: 'connection-failed', message: '网络连接中断' }
  }
  if (/invalid data found when processing input|invalid (?:media|container|playlist)|error parsing (?:the )?header|moov atom not found|could not detect (?:the )?format/i.test(text)) {
    return streamFailureForCode('media-format-invalid')
  }
  if (/unknown decoder|decoder .*not found|unsupported codec|codec .*not (?:currently )?supported|could not find codec parameters|not supported by the bitstream filter|error initializing bitstream filter|sample rate not set|could not write header \(incorrect codec parameters/i.test(text)) {
    return streamFailureForCode('media-codec-unsupported')
  }
  return undefined
}

export function classifyNetworkFailure(error: unknown, fallbackStage: StreamFailureStage = 'connect'): StreamFailure {
  if (error === undefined) return classifyNetworkDetails(undefined, fallbackStage)
  const detail = diagnosticDetails(error)
  const failure = classifyNetworkDetails(detail, fallbackStage)
  const wrapped = detail.failure
  if (isNonRetryableStreamFailure(failure)) {
    const safeDetail = sanitizeRefusalDetail(failure, detail)
    const { detail: _ignored, ...clean } = failure
    return safeDetail ? { ...clean, detail: safeDetail } : clean
  }
  // Avoid growing another wrapper whenever a classified failure is transported again.
  return { ...failure, detail: wrapped && typeof wrapped === 'object' && !Array.isArray(wrapped) && wrapped.detail
    ? diagnosticDetails(wrapped.detail) : detail }
}
function classifyNetworkDetails(error: unknown, fallbackStage: StreamFailureStage = 'connect'): StreamFailure {
  // Identify structured deterministic refusals across bounded `failure`/`detail`/`cause` wrappers
  // before falling back to generic `StreamFailureError` wrappers (`upstream-failed`) or TLS wording.
  const structuredRefusal = extractStructuredRefusal(error)
  if (structuredRefusal) return structuredRefusal

  let current = error
  const chain: { code?: unknown; status?: unknown; statusCode?: unknown; message?: unknown; cause?: unknown; name?: unknown; reason?: unknown; detail?: unknown; failure?: unknown }[] = []
  for (let depth = 0; current && depth < 8; depth++) {
    if (typeof current !== 'object') break
    const item = current as typeof chain[number]
    chain.push(item)
    if (item.name === 'StreamFailureError' && 'failure' in item) {
      const failure = item.failure
      if (failure && typeof failure === 'object') {
        const original = failure as StreamFailure
        const fixed = streamFailureForCode(original.code)
        const safe = fixed ?? classifyNetworkDetails(undefined, original.stage)
        const source = original.source === 'page' || original.source === 'media' ? original.source : undefined
        const nonRetryable = original.nonRetryable === true || isNonRetryableStreamFailure(safe)
        return {
          ...safe,
          ...(source ? { source } : {}),
          ...(nonRetryable ? { nonRetryable: true } : {}),
          ...(original.detail === undefined || nonRetryable ? {} : { detail: diagnosticDetails(original.detail) }),
        }
      }
    }
    current = item.cause
  }
  // Target or HTTPS proxy certificate failures remain connection failures, even
  // when a wrapper reports a more generic proxy error around the certificate.
  if (chain.some(item => /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|CERTIFICATE/i.test(String(item.code ?? ''))
    || typeof item.message === 'string' && /certificate|cert verify|unable to verify|self[- ]signed/i.test(item.message))) {
    return { stage: 'connect', code: 'tls-certificate', message: '服务器证书校验失败' }
  }
  const unreachable = (): StreamFailure => ({ stage: 'proxy', code: 'proxy-unreachable', message: '无法连接取流代理' })
  for (const item of chain) {
    if (item.name === 'ProxyError') {
      const failure = streamFailureForCode(item.reason)
      if (failure) return isNonRetryableStreamFailure(failure) ? { ...failure, nonRetryable: true } : failure
    }
    const code = typeof item.code === 'string' ? item.code : ''
    const refusal = streamRefusalFor(code, item.reason)
    if (refusal) return refusal
    const status = item.statusCode ?? item.status
    if (code === 'UND_ERR_PROXY_HANDSHAKE_TIMEOUT') return { stage: 'proxy', code: 'proxy-unreachable', message: '取流代理连接超时' }
    if (status === 407 || /PROXY|PRX_/i.test(code)) return { stage: 'proxy', code: 'proxy-rejected', message: '代理不可达或拒绝连接' }
    if (typeof status === 'number' && status >= 400 && status <= 599) return httpFailure(status)
    if (/ENOTFOUND|EAI_AGAIN|dns-failed/i.test(code)) return fallbackStage === 'proxy' ? unreachable()
      : { stage: 'connect', code: 'dns-failed', message: '域名解析失败' }
    if (/ECONNREFUSED/i.test(code)) return fallbackStage === 'proxy' ? unreachable()
      : { stage: 'connect', code: 'connection-refused', message: '网络连接被拒绝' }
    if (/ERR_TLS|ERR_SSL|TLS_FAILED/i.test(code)) return streamFailureForCode('tls-failed')!
    if (/TIMEOUT|ETIMEDOUT|TimeoutError/i.test(code) || item.name === 'TimeoutError') {
      return fallbackStage === 'proxy' ? unreachable() : { stage: 'connect', code: 'connection-timeout', message: '网络连接超时' }
    }
    if (/ENETUNREACH|EHOSTUNREACH/i.test(code)) {
      return fallbackStage === 'proxy' ? unreachable() : { stage: 'connect', code: 'connection-failed', message: '网络连接中断' }
    }
    if (/ECONNRESET|ECONNABORTED|UND_ERR_SOCKET/i.test(code)) {
      return fallbackStage === 'proxy'
        ? { stage: 'proxy', code: 'proxy-failed', message: '代理不可达或拒绝连接' }
        : { stage: 'connect', code: 'connection-failed', message: '网络连接中断' }
    }
    const known = streamFailureForCode(code)
    if (known) return isNonRetryableStreamFailure(known) ? { ...known, nonRetryable: true } : known
    const classified = typeof item.message === 'string' ? classifyFfmpegStderr(item.message) : undefined
    if (classified?.stage === 'connect' && fallbackStage === 'proxy' && ['dns-failed', 'connection-refused', 'connection-timeout'].includes(classified.code)) return unreachable()
    if (classified) return classified
  }
  switch (fallbackStage) {
    case 'resolve': return { stage: 'resolve', code: 'source-resolve-failed', message: '无法获取直播地址' }
    case 'proxy': return { stage: 'proxy', code: 'proxy-failed', message: '代理不可达或拒绝连接' }
    case 'http': return { stage: 'http', code: 'http-failed', message: '媒体服务器返回错误' }
    case 'stall': return { stage: 'stall', code: 'upstream-stalled', message: '直播数据暂未更新，正在重试' }
    case 'playback-not-ready': return { stage: 'playback-not-ready', code: 'playback-not-ready', message: '直播画面尚未就绪' }
    default: return { stage: 'connect', code: 'connection-failed', message: '网络连接失败' }
  }
}
