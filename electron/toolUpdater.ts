import { createHash, randomUUID } from 'node:crypto'
import { constants, createReadStream } from 'node:fs'
import { access, chmod, lstat, mkdir, open, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { toolVersion } from './toolVersions'
import { ytdlpReleaseAsset, type YtdlpReleaseAsset } from './toolPlatform'
import { diagnosticDetails } from '../server/errorDetails'
import { httpErrorDetails } from '../server/httpError'
import { StreamFailureError } from '../server/networkFailure'
import { networkContext, routeCandidates, type NetworkContext, type NetworkRoute } from '../server/networkPolicy'
import { ProxyError, safeFetch, type Resolver } from '../server/safeFetch'
import type { ErrorDetails } from '../src/core/errorDetails'

const API = 'https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest'
const VERSION = /^\d{4}\.\d{2}\.\d{2}(?:\.\d+)?$/
const HASH = /^[a-f0-9]{64}$/
const ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const MAX_EXE = 64 * 1_048_576
const MAX_JSON = 1_048_576
const MAX_SUMS = 128 * 1024
const IDLE_TIMEOUT_MS = 60_000
const TOTAL_TIMEOUT_MS = 10 * 60_000
const MAX_RETRY_AFTER_SECONDS = 24 * 3600
const FILE_LOCK_ERRNOS = new Set(['EBUSY', 'EPERM', 'EACCES', 'ETXTBSY', 'EAGAIN'])
const VERIFY_LOCK_ERRNOS = new Set(['EBUSY', 'EPERM', 'EACCES', 'ETXTBSY', 'ENOENT'])
const hosts = new Set(['api.github.com', 'github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com', 'github-releases.githubusercontent.com'])
type Entry = { id: string; version: string; sha256: string }
type Manifest = { schema: 1; active?: Entry; previous?: Entry }
export type UpdatePhase = 'idle' | 'checking' | 'downloading' | 'verifying' | 'ready' | 'current' | 'restored' | 'cancelled' | 'error'
export type UpdateErrorCode = 'network' | 'limit' | 'release' | 'checksum' | 'verification' | 'storage' | 'busy' | 'cancelled'
export type UpdateErrorReason =
  | 'proxy-unreachable'
  | 'proxy-rejected'
  | 'proxy-unsupported'
  | 'rate-limited'
  | 'tls-certificate'
  | 'timeout'
  | 'network-interrupted'
  | 'http-status'
  | 'untrusted-destination'
  | 'file-locked'
  | 'storage'
  | 'checksum'
  | 'verification'
  | 'release'
  | 'limit'
  | 'network'
export type ToolUpdateEgressMode = 'platform' | 'system' | 'custom' | 'direct'
export type ToolUpdateEgressProtocol = 'http' | 'https' | 'socks5' | 'direct' | 'unsupported' | 'unavailable'
export type ToolUpdateEgressProblem = 'socks4-unsupported' | 'proxy-type-unsupported' | 'network-storage-untrusted' | 'proxy-resolution-failed'
export interface ToolUpdateEgress {
  mode: ToolUpdateEgressMode
  protocol: ToolUpdateEgressProtocol
  fallbackDirect: boolean
  label: string
  detail?: string
  problem?: ToolUpdateEgressProblem
}
export interface ToolUpdateState {
  phase: UpdatePhase
  downloadedBytes: number
  totalBytes: number
  bytesPerSecond?: number
  downloadedVersion?: string
  activeVersion?: string
  previousVersion?: string
  message: string
  errorReason?: UpdateErrorReason
  errorHint?: string
  errorDetail?: ErrorDetails
}
export interface ToolUpdaterService {
  state(): ToolUpdateState
  update(): Promise<ToolUpdateState>
  cancel(): Promise<ToolUpdateState>
  restore(target: 'previous' | 'bundled'): Promise<ToolUpdateState>
  egress?(): Promise<ToolUpdateEgress>
}
type Transport = (url: string, init: RequestInit) => Promise<Response>

export interface UpdateErrorOptions extends ErrorOptions {
  reason?: UpdateErrorReason
  status?: number
  retryAfterSeconds?: number
  timeoutKind?: 'idle' | 'total' | 'connect'
  proxyProblem?: ToolUpdateEgressProblem
  tlsKind?: 'certificate' | 'handshake'
  networkKind?: 'dns' | 'refused' | 'interrupted'
  storageKind?: 'locked' | 'space' | 'generic'
}

export class UpdateError extends Error {
  readonly reason?: UpdateErrorReason
  readonly status?: number
  readonly retryAfterSeconds?: number
  readonly timeoutKind?: 'idle' | 'total' | 'connect'
  readonly proxyProblem?: ToolUpdateEgressProblem
  readonly tlsKind?: 'certificate' | 'handshake'
  readonly networkKind?: 'dns' | 'refused' | 'interrupted'
  readonly storageKind?: 'locked' | 'space' | 'generic'
  constructor(readonly code: UpdateErrorCode, options?: UpdateErrorOptions) {
    super(code, options)
    if (options?.reason !== undefined) this.reason = options.reason
    if (options?.status !== undefined) this.status = options.status
    if (options?.retryAfterSeconds !== undefined) this.retryAfterSeconds = options.retryAfterSeconds
    if (options?.timeoutKind !== undefined) this.timeoutKind = options.timeoutKind
    if (options?.proxyProblem !== undefined) this.proxyProblem = options.proxyProblem
    if (options?.tlsKind !== undefined) this.tlsKind = options.tlsKind
    if (options?.networkKind !== undefined) this.networkKind = options.networkKind
    if (options?.storageKind !== undefined) this.storageKind = options.storageKind
  }
}
const messages: Record<UpdateErrorCode, string> = {
  network: '下载失败，请检查网络后重试。已保留原版本。',
  limit: '更新内容超过安全大小限制，已取消并保留原版本。',
  release: '无法确认 GitHub 官方稳定版信息，已保留原版本。',
  checksum: '下载文件 SHA256 校验失败，未使用该更新，已保留原版本。',
  verification: '下载工具的版本验证失败，未启用该版本，已保留原版本。',
  storage: '更新保存失败，已保留原版本。',
  busy: '更新正在进行，请等待完成',
  cancelled: '已取消更新，已保留原版本',
}

function assertOfficialUrl(raw: string): URL {
  let parsed: URL
  try { parsed = new URL(raw) } catch { throw new UpdateError('network', { reason: 'untrusted-destination' }) }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port || parsed.hash || !hosts.has(parsed.hostname)) {
    throw new UpdateError('network', { reason: 'untrusted-destination' })
  }
  return parsed
}

function validateProxyUrl(raw?: string): { ok: true; protocol: 'http' | 'https' | 'socks5' } | { ok: false } {
  if (!raw || /[\s\x00-\x1f\x7f]/.test(raw)) return { ok: false }
  try {
    const url = new URL(raw)
    if (!['http:', 'https:', 'socks5:'].includes(url.protocol) || !url.hostname || url.hostname.includes('%')
      || !['', '/'].includes(url.pathname) || url.search || url.hash) return { ok: false }
    const user = decodeURIComponent(url.username)
    const pass = decodeURIComponent(url.password)
    if (url.protocol === 'socks5:' && (Buffer.byteLength(user) > 255 || Buffer.byteLength(pass) > 255)) return { ok: false }
    return { ok: true, protocol: url.protocol === 'socks5:' ? 'socks5' : url.protocol === 'https:' ? 'https' : 'http' }
  } catch { return { ok: false } }
}

function sanitizeRouteCandidate(route: NetworkRoute): NetworkRoute {
  if (route.kind === 'direct') return { kind: 'direct' }
  if (route.kind === 'unsupported') return { kind: 'unsupported', ...(route.reason ? { reason: route.reason } : {}) }
  const check = validateProxyUrl(route.proxyUrl)
  if (!check.ok) return { kind: 'unsupported', reason: 'proxy-type-unsupported' }
  if (route.kind === 'socks5' && check.protocol !== 'socks5') return { kind: 'unsupported', reason: 'proxy-type-unsupported' }
  if (route.kind === 'http' && check.protocol === 'socks5') return { kind: 'unsupported', reason: 'proxy-type-unsupported' }
  return { kind: route.kind, proxyUrl: route.proxyUrl }
}

function sanitizeNetworkRoute(route: NetworkRoute): NetworkRoute {
  const candidates = routeCandidates(route).map(sanitizeRouteCandidate)
  const [first = { kind: 'unsupported', reason: 'proxy-type-unsupported' } as NetworkRoute, ...alternatives] = candidates
  return alternatives.length ? { ...first, alternatives } : first
}

function proxyProtocolLabel(protocol: 'http' | 'https' | 'socks5'): string {
  return protocol === 'socks5' ? 'SOCKS5' : protocol === 'https' ? 'HTTPS' : 'HTTP'
}

/**
 * Strip playback-only media relaxations so official tool updates reuse only the proxy
 * route decision while always enforcing strict TLS, allowlisted hosts, and standard ports.
 */
export function createStrictToolNetwork(network: NetworkContext): NetworkContext {
  const invalidCustomProxy = network.media?.routing === 'custom' && !validateProxyUrl(network.media.proxyUrl).ok
  const invalidPlatformProxy = network.media?.routing === 'platform'
    && Boolean(network.media.youtubeProxyUrl)
    && !validateProxyUrl(network.media.youtubeProxyUrl).ok
  return {
    route: async (url) => {
      if (invalidCustomProxy || invalidPlatformProxy) {
        return { kind: 'unsupported', reason: 'proxy-type-unsupported' }
      }
      try {
        return sanitizeNetworkRoute(await network.route(url))
      } catch (error) {
        if (error instanceof StreamFailureError || (error instanceof Error && error.name === 'AbortError')) throw error
        throw new StreamFailureError({ stage: 'proxy', code: 'proxy-type-unsupported', message: '代理设置无效，请检查网络配置' })
      }
    },
    ...(network.signal ? { signal: network.signal } : {}),
  }
}

/** Summarize the effective update egress for the GitHub release API without disclosing proxy credentials or endpoints. */
export async function describeToolUpdateEgress(network: NetworkContext): Promise<ToolUpdateEgress> {
  const mode: ToolUpdateEgressMode = network.media?.routing ?? 'system'
  const prefFallbackDirect = Boolean(network.media?.fallbackDirect)
  if (mode === 'direct') {
    return {
      mode: 'direct',
      protocol: 'direct',
      fallbackDirect: false,
      label: '直接连接',
      detail: '取流网络已设为「全部直接连接」；若无法直连 GitHub，可在「设置 > 通用 > 网络」配置代理。',
    }
  }
  if (mode === 'custom') {
    const validated = validateProxyUrl(network.media?.proxyUrl)
    let protocol: 'http' | 'https' | 'socks5' | undefined = validated.ok ? validated.protocol : undefined
    if (!protocol && !network.media?.proxyUrl) {
      try {
        const resolved = sanitizeNetworkRoute(await network.route(API))
        if (resolved.kind === 'http' || resolved.kind === 'socks5') {
          const check = validateProxyUrl(resolved.proxyUrl)
          if (check.ok) protocol = check.protocol
        }
      } catch { protocol = undefined }
    }
    if (!protocol) {
      return {
        mode: 'custom',
        protocol: 'unsupported',
        fallbackDirect: false,
        problem: 'proxy-type-unsupported',
        label: '自定义代理配置无效',
        detail: '请在「设置 > 通用 > 网络」检查自定义代理地址或账号编码后重试。',
      }
    }
    return {
      mode: 'custom',
      protocol,
      fallbackDirect: prefFallbackDirect,
      label: `自定义 ${proxyProtocolLabel(protocol)} 代理${prefFallbackDirect ? '（代理不可达时可直连）' : ''}`,
      detail: '与海外取流共用自定义代理，始终校验官方域名与 TLS 证书。',
    }
  }
  if (mode === 'platform' && network.media?.youtubeProxyUrl) {
    const validated = validateProxyUrl(network.media.youtubeProxyUrl)
    if (!validated.ok) {
      return {
        mode: 'platform',
        protocol: 'unsupported',
        fallbackDirect: false,
        problem: 'proxy-type-unsupported',
        label: 'YouTube 专用代理配置无效',
        detail: '请在「设置 > 通用 > 网络」检查 YouTube 专用代理地址或账号编码后重试。',
      }
    }
    return {
      mode: 'platform',
      protocol: validated.protocol,
      fallbackDirect: prefFallbackDirect,
      label: `YouTube 专用 ${proxyProtocolLabel(validated.protocol)} 代理${prefFallbackDirect ? '（代理不可达时可直连）' : ''}`,
      detail: '与 YouTube 取流共用专用代理，始终校验官方域名与 TLS 证书。',
    }
  }
  try {
    const resolved = sanitizeNetworkRoute(await network.route(API))
    const candidates = routeCandidates(resolved)
    const firstUsableIndex = candidates.findIndex(candidate => candidate.kind === 'http' || candidate.kind === 'socks5' || candidate.kind === 'direct')
    const skippedUnsupported = candidates.slice(0, firstUsableIndex >= 0 ? firstUsableIndex : candidates.length)
      .find(candidate => candidate.kind === 'unsupported')
    const skippedProblem: ToolUpdateEgressProblem | undefined = skippedUnsupported
      ? (skippedUnsupported.reason === 'socks4-unsupported' ? 'socks4-unsupported' : 'proxy-type-unsupported')
      : undefined
    const firstUsable = firstUsableIndex >= 0 ? candidates[firstUsableIndex] : undefined
    const remaining = firstUsableIndex >= 0 ? candidates.slice(firstUsableIndex + 1) : []

    if (!firstUsable) {
      const problem: ToolUpdateEgressProblem = skippedProblem ?? 'proxy-type-unsupported'
      return {
        mode,
        protocol: 'unsupported',
        fallbackDirect: false,
        problem,
        label: problem === 'socks4-unsupported' ? '系统代理为 SOCKS4（暂不支持）' : '系统代理类型不受支持',
        detail: problem === 'socks4-unsupported'
          ? '请在代理软件中改用 HTTP 或 SOCKS5，或在「设置 > 通用 > 网络」配置自定义代理。'
          : '请在「设置 > 通用 > 网络」检查代理设置或改用 HTTP / SOCKS5 自定义代理。',
      }
    }

    if (firstUsable.kind === 'http' || firstUsable.kind === 'socks5') {
      const check = validateProxyUrl(firstUsable.proxyUrl)
      if (!check.ok) {
        return {
          mode,
          protocol: 'unsupported',
          fallbackDirect: false,
          problem: 'proxy-type-unsupported',
          label: '系统代理地址无效',
          detail: '请在「设置 > 通用 > 网络」检查代理设置或改用 HTTP / SOCKS5 自定义代理。',
        }
      }
      const hasDirectFallback = remaining.some(candidate => candidate.kind === 'direct')
      const fallbackTag = hasDirectFallback ? (prefFallbackDirect ? '（代理不可达时可直连）' : '（PAC 含直连回退）') : ''
      return {
        mode,
        protocol: check.protocol,
        fallbackDirect: hasDirectFallback,
        label: `系统 ${proxyProtocolLabel(check.protocol)} 代理${fallbackTag}`,
        detail: `按 GitHub API 预览当前系统代理出口${skippedProblem === 'socks4-unsupported' ? '（已跳过不支持的 SOCKS4 候选）' : ''}，下载跳转将按实际域名解析并始终校验 TLS 证书。`,
      }
    }

    // First usable candidate is DIRECT.
    if (skippedProblem) {
      return {
        mode,
        protocol: 'direct',
        fallbackDirect: true,
        problem: skippedProblem,
        label: skippedProblem === 'socks4-unsupported' ? '直接连接（已跳过不支持的 SOCKS4）' : '直接连接（已跳过不支持的代理）',
        detail: skippedProblem === 'socks4-unsupported'
          ? '系统代理包含暂不支持的 SOCKS4，按候选顺序将先尝试直连；建议改用 HTTP/SOCKS5 或配置自定义代理。'
          : '系统代理包含不受支持的候选，按候选顺序将先尝试直连；建议在「设置 > 通用 > 网络」配置自定义代理。',
      }
    }
    const pacPrefersDirect = remaining.some(candidate => candidate.kind === 'http' || candidate.kind === 'socks5')
    if (pacPrefersDirect) {
      return {
        mode,
        protocol: 'direct',
        fallbackDirect: prefFallbackDirect,
        label: '直接连接（PAC 规则优先直连）',
        detail: '按 GitHub API 预览当前 PAC 规则优先直连（下载跳转若命中不同 PAC 规则会分别解析）；若需强制走代理可在「设置 > 通用 > 网络」配置自定义代理。',
      }
    }
    return {
      mode,
      protocol: 'direct',
      fallbackDirect: prefFallbackDirect,
      label: prefFallbackDirect ? '直接连接（未检测到可用系统代理）' : '直接连接（未检测到系统代理）',
      detail: prefFallbackDirect
        ? '按 GitHub API 预览当前走直连（含代理读取失败后的直连回退）；若需走代理请在「设置 > 通用 > 网络」配置自定义代理。'
        : '若使用非 TUN / 非系统代理工具，请在「设置 > 通用 > 网络」将取流连接方式设为自定义代理。',
    }
  } catch {
    return {
      mode,
      protocol: 'unavailable',
      fallbackDirect: prefFallbackDirect,
      problem: 'proxy-resolution-failed',
      label: '无法读取系统代理',
      detail: '请检查系统代理设置，或在「设置 > 通用 > 网络」改用自定义代理。',
    }
  }
}

function formatRetryWait(seconds: number): string {
  return seconds < 60 ? `${seconds} 秒` : `${Math.ceil(seconds / 60)} 分钟`
}

function parseRetryAfterSeconds(headers: Headers, now = Date.now()): number | undefined {
  const retryAfter = headers.get('retry-after')?.trim()
  if (retryAfter) {
    if (/^\d{1,6}$/.test(retryAfter)) {
      const seconds = Number(retryAfter)
      if (seconds > 0 && seconds <= MAX_RETRY_AFTER_SECONDS) return seconds
    } else {
      const at = Date.parse(retryAfter)
      if (Number.isFinite(at)) {
        const seconds = Math.ceil((at - now) / 1000)
        if (seconds > 0 && seconds <= MAX_RETRY_AFTER_SECONDS) return seconds
      }
    }
  }
  const remaining = headers.get('x-ratelimit-remaining')?.trim()
  const reset = headers.get('x-ratelimit-reset')?.trim()
  if (remaining === '0' && reset && /^\d{9,12}$/.test(reset)) {
    const seconds = Math.ceil(Number(reset) - now / 1000)
    if (seconds > 0 && seconds <= MAX_RETRY_AFTER_SECONDS) return seconds
  }
  return undefined
}

function isGitHubRateLimited403(headers: Headers, details: ErrorDetails): boolean {
  if (parseRetryAfterSeconds(headers) !== undefined) return true
  if (headers.get('x-ratelimit-remaining')?.trim() === '0') return true
  const upstream = details.upstream
  if (upstream && typeof upstream === 'object' && !Array.isArray(upstream)) {
    const text = [upstream.message, upstream.title, upstream.error, upstream.detail]
      .filter((value): value is string => typeof value === 'string')
      .join(' ')
    if (/\bnot\s+rate\s+limit/i.test(text)) return false
    if (/rate limit exceeded|secondary rate limit|abuse detection|too many requests|\brate limited\b/i.test(text)) return true
  }
  return false
}

const STANDARD_HTTP_STATUS_TEXT: Readonly<Record<number, string>> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  407: 'Proxy Authentication Required',
  408: 'Request Timeout',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
  504: 'Gateway Timeout',
}

function collectErrorChain(error: unknown): Record<string, unknown>[] {
  const queue: unknown[] = [error]
  const seen = new WeakSet<object>()
  const chain: Record<string, unknown>[] = []
  while (queue.length && chain.length < 16) {
    const current = queue.shift()
    if (!current || typeof current !== 'object' || seen.has(current)) continue
    seen.add(current)
    const item = current as Record<string, unknown>
    chain.push(item)
    if ('cause' in item && item.cause !== undefined) queue.push(item.cause)
    if ('detail' in item && item.detail !== undefined) queue.push(item.detail)
    if ('failure' in item && item.failure !== undefined) queue.push(item.failure)
    if (Array.isArray(item.errors)) queue.push(...item.errors)
  }
  return chain
}

function extractErrnoCode(error: unknown): string | undefined {
  for (const item of collectErrorChain(error)) {
    if (typeof item.code === 'string' && /^[A-Z][A-Z0-9_]{1,31}$/.test(item.code)) return item.code
  }
  return undefined
}

function extractSyscall(error: unknown): string | undefined {
  for (const item of collectErrorChain(error)) {
    if (typeof item.syscall === 'string' && /^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/.test(item.syscall)) return item.syscall
  }
  return undefined
}

/** Strictly allowlisted cause summary for unclassified network failures; arbitrary exception text is never copied verbatim. */
function safeUnclassifiedCauseMessage(raw: string): string | undefined {
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (trimmed === 'Offline fixture network failure') return trimmed
  if (/^Download failed(?:\b|$)/i.test(trimmed)) return 'Download failed'
  return undefined
}

/** Build strictly allowlisted updater diagnostics so proxy endpoints, credentials, local paths and raw HTTP bodies never leak. */
function buildUpdateErrorDetail(error: UpdateError): ErrorDetails {
  const reason: UpdateErrorReason = error.reason ?? (error.code === 'busy' || error.code === 'cancelled' ? 'network' : error.code)
  const fields: Record<string, unknown> = {
    code: error.code,
    reason,
    ...(error.status !== undefined ? { status: error.status } : {}),
    ...(error.retryAfterSeconds !== undefined ? { retryAfterSeconds: error.retryAfterSeconds } : {}),
    ...(error.timeoutKind ? { timeoutKind: error.timeoutKind } : {}),
    ...(error.proxyProblem ? { proxyProblem: error.proxyProblem } : {}),
    ...(error.tlsKind ? { tlsKind: error.tlsKind } : {}),
    ...(error.networkKind ? { networkKind: error.networkKind } : {}),
    ...(error.storageKind ? { storageKind: error.storageKind } : {}),
  }
  const causeChain = error.cause !== undefined ? collectErrorChain(error.cause) : []
  const cause: Record<string, unknown> = {}
  for (const item of causeChain) {
    if (cause.code === undefined && typeof item.code === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(item.code)) {
      cause.code = item.code
    }
    if (cause.syscall === undefined && typeof item.syscall === 'string' && /^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/.test(item.syscall)) {
      cause.syscall = item.syscall
    }
    const status = typeof item.statusCode === 'number' ? item.statusCode : typeof item.status === 'number' ? item.status : undefined
    if (cause.status === undefined && status !== undefined && Number.isInteger(status) && status >= 400 && status <= 599) {
      cause.status = status
      const standardText = STANDARD_HTTP_STATUS_TEXT[status]
      if (standardText) cause.statusText = standardText
    }
  }
  // Never echo arbitrary exception text into diagnostics; only allow known static summary phrases.
  if (reason === 'network' && error.cause && typeof error.cause === 'object' && 'message' in error.cause && typeof (error.cause as { message?: unknown }).message === 'string') {
    const safeMessage = safeUnclassifiedCauseMessage((error.cause as { message: string }).message)
    if (safeMessage) cause.message = safeMessage
  }
  if (Object.keys(cause).length) fields.cause = cause
  return diagnosticDetails(fields)
}

function classifyStorageError(error: unknown): UpdateError {
  if (error instanceof UpdateError) return error
  const errno = extractErrnoCode(error)
  const syscall = extractSyscall(error)
  const cause = errno || syscall ? { ...(errno ? { code: errno } : {}), ...(syscall ? { syscall } : {}) } : undefined
  if (errno && FILE_LOCK_ERRNOS.has(errno)) {
    return new UpdateError('storage', { reason: 'file-locked', storageKind: 'locked', ...(cause ? { cause } : {}) })
  }
  if (errno === 'ENOSPC') {
    return new UpdateError('storage', { reason: 'storage', storageKind: 'space', ...(cause ? { cause } : {}) })
  }
  return new UpdateError('storage', { reason: 'storage', storageKind: 'generic', ...(cause ? { cause } : {}) })
}

function hasProxy407Signal(chain: Record<string, unknown>[]): boolean {
  return chain.some(item => item.status === 407 || item.statusCode === 407
    || (typeof item.message === 'string' && /Proxy response \(407\)|HTTP (?:error )?407\b/i.test(item.message)))
}

function hasTlsCertificateSignal(chain: Record<string, unknown>[]): boolean {
  return chain.some(item => /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|CERTIFICATE/i.test(String(item.code ?? ''))
    || (typeof item.message === 'string' && /certificate|cert verify|unable to verify|self[- ]signed|hostname\/ip does not match/i.test(item.message)))
}

function hasTlsHandshakeSignal(chain: Record<string, unknown>[]): boolean {
  return chain.some(item => /ERR_TLS|ERR_SSL|TLS_FAILED/i.test(String(item.code ?? ''))
    || (typeof item.message === 'string' && /\b(?:TLS|SSL)\b.*(?:handshake|alert|error|fail)/i.test(item.message)))
}

function classifyTransportError(error: unknown): UpdateError {
  if (error instanceof UpdateError) return error
  if (error instanceof ProxyError) {
    if (error.reason === 'dns-failed') return new UpdateError('network', { reason: 'network-interrupted', networkKind: 'dns', cause: error })
    if (['invalid-url', 'bad-scheme', 'bad-port', 'host-not-allowed', 'too-many-redirects'].includes(error.reason)) {
      return new UpdateError('network', { reason: 'untrusted-destination', cause: error })
    }
  }
  const chain = collectErrorChain(error)
  // Certificate failures always take precedence even when wrapped inside a proxy failure.
  if (hasTlsCertificateSignal(chain)) {
    return new UpdateError('network', { reason: 'tls-certificate', tlsKind: 'certificate', cause: error })
  }
  if (hasTlsHandshakeSignal(chain)) {
    return new UpdateError('network', { reason: 'tls-certificate', tlsKind: 'handshake', cause: error })
  }
  if (error instanceof StreamFailureError) {
    const code = error.failure.code
    if (code === 'socks4-unsupported' || code === 'proxy-type-unsupported' || code === 'network-storage-untrusted' || code === 'proxy-resolution-failed') {
      return new UpdateError('network', { reason: 'proxy-unsupported', proxyProblem: code, cause: error })
    }
    if (code === 'proxy-rejected' || code === 'http-407') {
      const is407 = code === 'http-407' || hasProxy407Signal(chain)
      return new UpdateError('network', { reason: 'proxy-rejected', ...(is407 ? { status: 407 } : {}), cause: error })
    }
    if (code === 'proxy-unreachable') return new UpdateError('network', { reason: 'proxy-unreachable', cause: error })
    if (code === 'proxy-failed') {
      if (chain.some(item => String(item.code ?? '') === 'UND_ERR_SOCKS5_REPLY_5')) {
        return new UpdateError('network', { reason: 'network-interrupted', networkKind: 'refused', cause: error })
      }
      const is407 = hasProxy407Signal(chain)
      const rejected = is407 || chain.some(item => /SOCKS5_AUTH|UND_ERR_SOCKS5_REPLY_2\b|PRX_AUTH|PROXY_AUTH/i.test(String(item.code ?? ''))
        || (typeof item.message === 'string' && /Proxy response \(40[37]\)|HTTP Tunneling/i.test(item.message)))
      return new UpdateError('network', { reason: rejected ? 'proxy-rejected' : 'proxy-unreachable', ...(is407 ? { status: 407 } : {}), cause: error })
    }
    if (code === 'tls-certificate') return new UpdateError('network', { reason: 'tls-certificate', tlsKind: 'certificate', cause: error })
    if (code === 'tls-failed') return new UpdateError('network', { reason: 'tls-certificate', tlsKind: 'handshake', cause: error })
    if (code === 'connection-timeout') return new UpdateError('network', { reason: 'timeout', timeoutKind: 'connect', cause: error })
    if (code === 'dns-failed') return new UpdateError('network', { reason: 'network-interrupted', networkKind: 'dns', cause: error })
    if (code === 'connection-refused') return new UpdateError('network', { reason: 'network-interrupted', networkKind: 'refused', cause: error })
    if (code === 'connection-failed') return new UpdateError('network', { reason: 'network-interrupted', networkKind: 'interrupted', cause: error })
    if (code === 'http-429') {
      return new UpdateError('network', { reason: 'rate-limited', status: 429, cause: error })
    }
    if (code === 'http-403') {
      return new UpdateError('network', { reason: 'http-status', status: 403, cause: error })
    }
  }
  for (const item of chain) {
    if (item instanceof URIError || item.name === 'URIError') {
      return new UpdateError('network', { reason: 'proxy-unsupported', proxyProblem: 'proxy-type-unsupported', cause: error })
    }
    const code = typeof item.code === 'string' ? item.code : ''
    const message = typeof item.message === 'string' ? item.message : ''
    const status = typeof item.statusCode === 'number' ? item.statusCode : typeof item.status === 'number' ? item.status : undefined
    if (code === 'UND_ERR_SOCKS5_REPLY_5') {
      return new UpdateError('network', { reason: 'network-interrupted', networkKind: 'refused', cause: error })
    }
    if (status === 407 || /SOCKS5_AUTH|UND_ERR_SOCKS5_REPLY_2\b|PRX_AUTH|PROXY_AUTH/i.test(code) || /HTTP (?:error )?407|Proxy response \([45]\d{2}\).*HTTP Tunneling/i.test(message)) {
      const is407 = status === 407 || /Proxy response \(407\)|HTTP (?:error )?407\b/i.test(message)
      return new UpdateError('network', { reason: 'proxy-rejected', ...(is407 ? { status: 407 } : {}), cause: error })
    }
    if (code === 'UND_ERR_PROXY_HANDSHAKE_TIMEOUT' || /UND_ERR_SOCKS5_|PROXY|PRX_/i.test(code)) {
      return new UpdateError('network', { reason: 'proxy-unreachable', cause: error })
    }
    if (/系统代理类型不受支持|系统代理地址无效/.test(message)) {
      return new UpdateError('network', { reason: 'proxy-unsupported', proxyProblem: 'proxy-type-unsupported', cause: error })
    }
    if (/ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|TimeoutError/i.test(code) || item.name === 'TimeoutError') {
      return new UpdateError('network', { reason: 'timeout', timeoutKind: 'connect', cause: error })
    }
    if (/ENOTFOUND|EAI_AGAIN/i.test(code)) {
      return new UpdateError('network', { reason: 'network-interrupted', networkKind: 'dns', cause: error })
    }
    if (code === 'ECONNREFUSED') {
      return new UpdateError('network', { reason: 'network-interrupted', networkKind: 'refused', cause: error })
    }
    if (/ECONNRESET|EPIPE|ECONNABORTED|ENETUNREACH|EHOSTUNREACH|UND_ERR_SOCKET|UND_ERR_CLOSED|UND_ERR_ABORTED/i.test(code)) {
      return new UpdateError('network', { reason: 'network-interrupted', networkKind: 'interrupted', cause: error })
    }
  }
  return new UpdateError('network', { reason: 'network', cause: error })
}

function describeUpdateFailure(error: UpdateError): { reason: UpdateErrorReason; message: string; hint?: string } {
  const reason: UpdateErrorReason = error.reason ?? (error.code === 'busy' || error.code === 'cancelled' ? 'network' : error.code)
  switch (reason) {
    case 'proxy-unreachable':
      return {
        reason,
        message: '无法连接代理服务器，无法访问 GitHub 更新源。已保留原版本。',
        hint: '请确认代理软件已启动，并在「设置 > 通用 > 网络」检查代理地址与端口后重试。',
      }
    case 'proxy-rejected':
      return {
        reason,
        message: error.status === 407
          ? '代理服务器要求认证或拒绝连接（HTTP 407）。已保留原版本。'
          : '代理服务器拒绝连接或认证失败。已保留原版本。',
        hint: '请在「设置 > 通用 > 网络」检查代理账号、协议类型或连接权限后重试。',
      }
    case 'proxy-unsupported':
      return {
        reason,
        message: error.proxyProblem === 'socks4-unsupported'
          ? '当前代理为 SOCKS4，暂不支持用于工具更新。已保留原版本。'
          : error.proxyProblem === 'network-storage-untrusted'
            ? '网络配置文件权限或所有者校验失败，已阻止工具更新联网。已保留原版本。'
            : '无法读取或不支持当前代理设置。已保留原版本。',
        hint: error.proxyProblem === 'socks4-unsupported'
          ? '请在代理软件中改用 HTTP 或 SOCKS5，或在「设置 > 通用 > 网络」配置自定义代理。'
          : error.proxyProblem === 'network-storage-untrusted'
            ? '请在「设置 > 通用 > 网络」检查网络配置文件的权限与所有者后重试。'
            : '请检查系统代理状态，或在「设置 > 通用 > 网络」配置 HTTP / SOCKS5 自定义代理后重试。',
      }
    case 'rate-limited': {
      const statusLabel = error.status === 429 ? 'HTTP 429' : 'HTTP 403'
      const waitText = error.retryAfterSeconds ? formatRetryWait(error.retryAfterSeconds) : undefined
      return {
        reason,
        message: waitText
          ? `GitHub 接口触发限流（${statusLabel}），请约 ${waitText} 后重试或切换代理节点。已保留原版本。`
          : error.status === 403
            ? 'GitHub 接口触发限流或拒绝访问（HTTP 403），请稍后重试或切换代理节点。已保留原版本。'
            : 'GitHub 接口触发限流（HTTP 429），请稍后重试或切换代理节点。已保留原版本。',
        hint: '共享代理出口容易触发 GitHub 匿名请求限流，切换代理节点或稍后再试通常即可恢复。',
      }
    }
    case 'tls-certificate':
      return {
        reason,
        message: error.tlsKind === 'handshake'
          ? 'TLS 安全连接握手失败，已保留原版本。'
          : 'TLS 证书校验失败，已中止不安全连接。已保留原版本。',
        hint: error.tlsKind === 'handshake'
          ? '请检查代理节点稳定性或网络防火墙设置后重试。'
          : '工具更新始终强制校验证书，请检查系统时间、代理证书或网络环境后重试。',
      }
    case 'timeout':
      return {
        reason,
        message: error.timeoutKind === 'total'
          ? '下载总耗时超时，已保留原版本。'
          : error.timeoutKind === 'connect'
            ? '连接 GitHub 更新源超时，已保留原版本。'
            : '下载超时（长时间未收到数据），已保留原版本。',
        hint: error.timeoutKind === 'connect'
          ? '请检查代理是否可用，或在「设置 > 通用 > 网络」配置自定义代理后重试。'
          : '请检查代理速度或切换更稳定的代理节点后重试。',
      }
    case 'network-interrupted':
      return {
        reason,
        message: error.networkKind === 'dns'
          ? '无法解析 GitHub 域名，已保留原版本。'
          : error.networkKind === 'refused'
            ? '连接 GitHub 更新源被拒绝，已保留原版本。'
            : '下载过程中网络连接中断，已保留原版本。',
        hint: error.networkKind === 'dns'
          ? '请检查本机 DNS 或在「设置 > 通用 > 网络」配置可用代理后重试。'
          : '请检查代理连接稳定性或防火墙设置后重试。',
      }
    case 'http-status': {
      const status = error.status
      return {
        reason,
        message: status === 403
          ? 'GitHub 更新源拒绝访问（HTTP 403），请检查代理节点或稍后重试。已保留原版本。'
          : status === 404
            ? '未在 GitHub 找到对应的稳定版文件（HTTP 404），已保留原版本。'
            : status && status >= 500
              ? `GitHub 更新源暂时不可用（HTTP ${status}），请稍后重试。已保留原版本。`
              : status
                ? `GitHub 更新源返回异常状态（HTTP ${status}），请稍后重试。已保留原版本。`
                : messages.network,
        hint: status === 403
          ? '当前代理出口可能被 GitHub 限制访问，建议切换代理节点后重试。'
          : '这通常是 GitHub 发布服务临时波动，请稍后重试。',
      }
    }
    case 'untrusted-destination':
      return {
        reason,
        message: '更新地址未通过官方域名安全校验，已中止下载并保留原版本。',
        hint: '工具更新仅允许访问 GitHub 官方发布域名，请检查是否存在异常网络重定向。',
      }
    case 'file-locked':
      return {
        reason,
        message: error.code === 'verification'
          ? '新版本 yt-dlp 无法执行验证，可能被安全软件拦截或文件被占用。已保留原版本。'
          : '更新文件被占用或写入受阻（可能被进程或杀毒软件锁定），已保留原版本。',
        hint: error.code === 'verification'
          ? '请检查 Windows Defender 或杀毒软件拦截记录并放行后重试。'
          : '请先停止正在播放的直播，或检查杀毒软件是否拦截应用数据目录后重试。',
      }
    case 'checksum':
      return {
        reason,
        message: messages.checksum,
        hint: '文件传输可能损坏或被中间网络篡改，请切换网络或代理节点后重新下载。',
      }
    case 'verification':
      return {
        reason,
        message: messages.verification,
        hint: '下载的可执行文件未通过官方版本自检，请稍后重新下载。',
      }
    case 'storage':
      return {
        reason,
        message: error.storageKind === 'space' ? '磁盘空间不足，更新保存失败，已保留原版本。' : messages.storage,
        hint: error.storageKind === 'space'
          ? '请清理磁盘空间后重试。'
          : '请检查应用数据目录写入权限或杀毒软件拦截后重试。',
      }
    case 'release':
      return {
        reason,
        message: messages.release,
        hint: '请稍后重试；若当前平台不受自动更新支持，将继续使用内置版本。',
      }
    case 'limit':
      return {
        reason,
        message: messages.limit,
        hint: '请稍后重试，或等待 GitHub 官方发布稳定后再次检查。',
      }
    default:
      return {
        reason: 'network',
        message: messages.network,
        hint: '若使用非 TUN 模式代理，请在「设置 > 通用 > 网络」配置自定义代理后重试。',
      }
  }
}

function readWithSignal(reader: ReadableStreamDefaultReader<Uint8Array>, signal: AbortSignal): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('aborted'))
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener('abort', onAbort)
      reject(signal.reason ?? new Error('aborted'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    reader.read().then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value) },
      error => { signal.removeEventListener('abort', onAbort); reject(error) },
    )
  })
}

async function boundedCancelStream(cancelable: { cancel(): Promise<unknown> } | null | undefined, timeoutMs = 1_000): Promise<void> {
  if (!cancelable) return
  let timer: ReturnType<typeof setTimeout> | undefined
  const settled = Promise.resolve().then(() => cancelable.cancel()).catch(() => {})
  try {
    await Promise.race([
      settled,
      new Promise<void>(resolve => {
        timer = setTimeout(resolve, timeoutMs)
        timer.unref?.()
      }),
    ])
  } finally { clearTimeout(timer) }
}
function entry(value: unknown): value is Entry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const v = value as Entry
  return Object.keys(v).sort().join(',') === 'id,sha256,version' && typeof v.id === 'string' && ID.test(v.id)
    && typeof v.version === 'string' && VERSION.test(v.version) && typeof v.sha256 === 'string' && HASH.test(v.sha256)
}
export function parseManagedManifest(text: string): Manifest {
  if (Buffer.byteLength(text) > 4096) throw new UpdateError('storage')
  const v: unknown = JSON.parse(text)
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new UpdateError('storage')
  const m = v as Manifest
  if (m.schema !== 1 || Object.keys(m).some(k => !['schema', 'active', 'previous'].includes(k))
    || (m.active !== undefined && !entry(m.active)) || (m.previous !== undefined && !entry(m.previous))) throw new UpdateError('storage')
  return m
}
export async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256')
  let length = 0
  for await (const bytes of createReadStream(file)) {
    length += bytes.length
    if (length > MAX_EXE) throw new UpdateError('limit')
    hash.update(bytes)
  }
  return hash.digest('hex')
}
/** Route official tool updates through the effective overseas/system proxy while keeping strict TLS and SSRF policy. */
export function createOfficialToolTransport(options: { network?: () => NetworkContext; fetchImpl?: typeof fetch; resolve?: Resolver } = {}): Transport {
  return async (url, init) => {
    const parsed = assertOfficialUrl(url)
    const strictNetwork = createStrictToolNetwork(options.network?.() ?? networkContext())
    const { response } = await safeFetch(url, {
      enabled: true, hosts: [parsed.hostname], allowNonStandardPorts: false, maxRedirects: 0, requestTimeoutMs: IDLE_TIMEOUT_MS,
    }, {
      method: init.method ?? 'GET',
      headers: init.headers as Record<string, string> | undefined,
      signal: init.signal ?? undefined,
      manualRedirect: true,
      network: strictNetwork,
      fetchImpl: options.fetchImpl ?? ((input, requestInit) => globalThis.fetch(input, requestInit)),
      resolve: options.resolve,
    })
    return response
  }
}

/** All URLs are constructed in main. The injected transport is a test seam, never an IPC input. */
export async function officialDownload(url: string, limit: number, consume: (bytes: Buffer) => Promise<void>, transport: Transport = createOfficialToolTransport(), externalSignal?: AbortSignal): Promise<void> {
  if (externalSignal?.aborted) throw new UpdateError('cancelled')
  const controller = new AbortController()
  const signal = externalSignal ? AbortSignal.any([controller.signal, externalSignal]) : controller.signal
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  const abortState: { source?: 'external' | 'idle' | 'total' } = {}
  const getAbortSource = (): 'external' | 'idle' | 'total' | undefined => abortState.source
  const onExternalAbort = () => { abortState.source ??= 'external' }
  externalSignal?.addEventListener('abort', onExternalAbort, { once: true })
  const resetIdle = () => {
    clearTimeout(idleTimer)
    idleTimer = setTimeout(() => {
      abortState.source ??= 'idle'
      controller.abort(new Error('Download idle timeout'))
    }, IDLE_TIMEOUT_MS)
  }
  const totalTimer = setTimeout(() => {
    abortState.source ??= 'total'
    controller.abort(new Error('Download total timeout'))
  }, TOTAL_TIMEOUT_MS)
  resetIdle()
  try {
    let current = url
    for (let redirects = 0; redirects <= 4; redirects++) {
      const preSource = getAbortSource()
      if (preSource === 'idle' || preSource === 'total') {
        throw new UpdateError('network', { reason: 'timeout', timeoutKind: preSource })
      }
      if (preSource === 'external' || externalSignal?.aborted) throw new UpdateError('cancelled')
      const parsed = assertOfficialUrl(current)
      resetIdle()
      const response = await transport(current, { redirect: 'manual', signal,
        headers: { 'User-Agent': 'Fy1Sync-Manual-Updater', 'Accept-Encoding': 'identity', Accept: parsed.hostname === 'api.github.com' ? 'application/vnd.github+json' : 'application/octet-stream' } })
      const respSource = getAbortSource()
      if (respSource === 'idle' || respSource === 'total') {
        await boundedCancelStream(response.body)
        throw new UpdateError('network', { reason: 'timeout', timeoutKind: respSource })
      }
      if (respSource === 'external' || externalSignal?.aborted) { await boundedCancelStream(response.body); throw new UpdateError('cancelled') }
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        await boundedCancelStream(response.body)
        const redirectSource = getAbortSource()
        if (redirectSource === 'idle' || redirectSource === 'total') {
          throw new UpdateError('network', { reason: 'timeout', timeoutKind: redirectSource })
        }
        if (redirectSource === 'external' || externalSignal?.aborted) throw new UpdateError('cancelled')
        const location = response.headers.get('location')
        if (!location || redirects === 4) throw new UpdateError('network', { reason: 'untrusted-destination' })
        try { current = new URL(location, current).href } catch { throw new UpdateError('network', { reason: 'untrusted-destination' }) }
        continue
      }
      if (response.status !== 200 || !response.body) {
        const retryAfterSeconds = parseRetryAfterSeconds(response.headers)
        let onDetailsAbort: (() => void) | undefined
        const detailsPromise = httpErrorDetails(response)
        const details = signal.aborted
          ? undefined
          : await Promise.race([
            detailsPromise,
            new Promise<undefined>(resolve => {
              onDetailsAbort = () => resolve(undefined)
              signal.addEventListener('abort', onDetailsAbort, { once: true })
            }),
          ]).finally(() => {
            if (onDetailsAbort) signal.removeEventListener('abort', onDetailsAbort)
          })
        // Swallow late rejection if aborted early while httpErrorDetails finishes its bounded reader cleanup.
        void detailsPromise.catch(() => {})
        const errSource = getAbortSource()
        if (errSource === 'idle' || errSource === 'total') {
          throw new UpdateError('network', { reason: 'timeout', timeoutKind: errSource })
        }
        if (errSource === 'external' || (externalSignal?.aborted && errSource === undefined)) {
          throw new UpdateError('cancelled')
        }
        const resolvedDetails = details ?? { status: response.status }
        if (response.status === 407) throw new UpdateError('network', { reason: 'proxy-rejected', status: 407, cause: resolvedDetails })
        if (response.status === 429 || (response.status === 403 && isGitHubRateLimited403(response.headers, resolvedDetails))) {
          throw new UpdateError('network', { reason: 'rate-limited', status: response.status, ...(retryAfterSeconds ? { retryAfterSeconds } : {}), cause: resolvedDetails })
        }
        if (response.status === 200 && !response.body) {
          throw new UpdateError('network', { reason: 'network-interrupted', networkKind: 'interrupted', cause: resolvedDetails })
        }
        throw new UpdateError('network', { reason: 'http-status', status: response.status, cause: resolvedDetails })
      }
      if (response.headers.has('content-encoding') && response.headers.get('content-encoding') !== 'identity') {
        await boundedCancelStream(response.body)
        throw new UpdateError('network', { reason: 'network-interrupted', networkKind: 'interrupted' })
      }
      const length = response.headers.get('content-length')
      if (length !== null && (!/^\d+$/.test(length) || Number(length) > limit)) { await boundedCancelStream(response.body); throw new UpdateError('limit') }
      const reader = response.body.getReader()
      let count = 0
      try {
        for (;;) {
          resetIdle()
          const next = await readWithSignal(reader, signal)
          const source = getAbortSource()
          if (source === 'external' || (externalSignal?.aborted && source === undefined)) throw new UpdateError('cancelled')
          if (source === 'idle' || source === 'total' || controller.signal.aborted) {
            throw new UpdateError('network', { reason: 'timeout', timeoutKind: source === 'total' ? 'total' : 'idle' })
          }
          if (next.done) break
          count += next.value.byteLength
          if (count > limit) throw new UpdateError('limit')
          await consume(Buffer.from(next.value))
        }
      } finally {
        await boundedCancelStream(reader)
        try { reader.releaseLock() } catch { /* Ignore release errors after forced cancellation. */ }
      }
      const postSource = getAbortSource()
      if (postSource === 'external' || (externalSignal?.aborted && postSource === undefined)) throw new UpdateError('cancelled')
      if (postSource === 'idle' || postSource === 'total') {
        throw new UpdateError('network', { reason: 'timeout', timeoutKind: postSource === 'total' ? 'total' : 'idle' })
      }
      if (!count || (length !== null && count !== Number(length))) {
        throw new UpdateError('network', { reason: 'network-interrupted', networkKind: 'interrupted' })
      }
      return
    }
    throw new UpdateError('network', { reason: 'untrusted-destination' })
  } catch (error) {
    const source = getAbortSource()
    if (source === 'external' || (externalSignal?.aborted && source === undefined)) throw new UpdateError('cancelled')
    if (error instanceof UpdateError) throw error
    if (source === 'idle' || source === 'total' || controller.signal.aborted) {
      const timeoutKind = source === 'total' ? 'total' : 'idle'
      throw new UpdateError('network', {
        reason: 'timeout',
        timeoutKind,
        cause: error instanceof Error ? error : new Error(timeoutKind === 'total' ? 'Download total timeout' : 'Download idle timeout'),
      })
    }
    throw classifyTransportError(error)
  } finally {
    externalSignal?.removeEventListener('abort', onExternalAbort)
    clearTimeout(idleTimer)
    clearTimeout(totalTimer)
  }
}
async function downloadBytes(url: string, limit: number, transport?: Transport, signal?: AbortSignal): Promise<Buffer> {
  const chunks: Buffer[] = []
  await officialDownload(url, limit, async bytes => { chunks.push(bytes) }, transport, signal)
  return Buffer.concat(chunks)
}
function release(value: unknown, assetName: YtdlpReleaseAsset): { version: string; exe: string; sums: string; size: number } {
  if (!value || typeof value !== 'object') throw new UpdateError('release')
  const r = value as Record<string, unknown>
  if (typeof r.tag_name !== 'string' || !VERSION.test(r.tag_name) || r.draft !== false || r.prerelease !== false || !Array.isArray(r.assets) || r.assets.length > 100) throw new UpdateError('release')
  const assets = r.assets
  const base = `https://github.com/yt-dlp/yt-dlp/releases/download/${r.tag_name}/`
  const asset = (name: string, limit: number) => {
    const found = assets.filter((a: unknown) => a && typeof a === 'object' && (a as Record<string, unknown>).name === name) as Record<string, unknown>[]
    const a = found[0]
    if (found.length !== 1 || !a || a.browser_download_url !== base + name || !Number.isSafeInteger(a.size) || (a.size as number) <= 0 || (a.size as number) > limit) throw new UpdateError('release')
    return { url: base + name, size: a.size as number }
  }
  const exe = asset(assetName, MAX_EXE), sums = asset('SHA2-256SUMS', MAX_SUMS)
  return { version: r.tag_name, exe: exe.url, sums: sums.url, size: exe.size }
}
export function releaseChecksum(text: string, assetName: YtdlpReleaseAsset = 'yt-dlp.exe'): string {
  const escapedName = assetName.replaceAll('.', '\\.')
  const name = new RegExp(`(?:\\s|\\*)${escapedName}(?:\\s|$)`)
  const matches = text.split(/\r?\n/).filter(line => name.test(line))
  if (matches.length !== 1) throw new UpdateError('checksum')
  const match = new RegExp(`^([a-fA-F0-9]{64}) [ *]${escapedName}$`).exec(matches[0]!)
  if (!match) throw new UpdateError('checksum')
  return match[1]!.toLowerCase()
}

function samePhysicalPath(actual: string, expected: string): boolean {
  const a = path.resolve(actual), b = path.resolve(expected)
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

/** Async equivalent of privateStorage.containedPath that preserves transient OS lock errnos (EBUSY/EACCES/EPERM). */
async function assertContainedPath(root: string, target: string): Promise<string> {
  const base = path.resolve(root)
  const resolved = path.resolve(target)
  const relative = path.relative(base, resolved)
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new UpdateError('storage')
  }
  const baseStat = await lstat(base)
  if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) throw new UpdateError('storage')
  const canonicalBase = await realpath(base)
  let cursor = base
  for (const component of relative.split(path.sep)) {
    cursor = path.join(cursor, component)
    try {
      const componentStat = await lstat(cursor)
      if (componentStat.isSymbolicLink()) throw new UpdateError('storage')
      const canonicalCursor = await realpath(cursor)
      const physical = process.platform === 'win32'
        ? path.relative(canonicalBase.toLowerCase(), canonicalCursor.toLowerCase())
        : path.relative(canonicalBase, canonicalCursor)
      if (!physical || physical === '..' || physical.startsWith(`..${path.sep}`) || path.isAbsolute(physical)) {
        throw new UpdateError('storage')
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') break
      throw error
    }
  }
  return resolved
}

function compareToolVersions(a: string, b: string): number {
  const left = a.split('.').map(Number)
  const right = b.split('.').map(Number)
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

type EntryValidation = { status: 'ok'; file: string } | { status: 'invalid' } | { status: 'transient'; cause: unknown }

const TRANSIENT_VALIDATE_ERRNOS = new Set(['EBUSY', 'ETXTBSY', 'EAGAIN'])

export class ManagedYtdlp implements ToolUpdaterService {
  private readonly root: string
  private readonly userData: string
  private readonly platform: NodeJS.Platform
  private readonly assetName: YtdlpReleaseAsset | undefined
  private readonly filename: string
  private readonly transport: Transport
  private manifest: Manifest = { schema: 1 }
  private initialized?: Promise<void>
  private flight?: Promise<ToolUpdateState>
  private abort?: AbortController
  private committing = false
  private savingManifest = false
  private status: ToolUpdateState = { phase: 'idle', downloadedBytes: 0, totalBytes: 0, message: '仅手动检查官方稳定版，启动时不联网' }
  constructor(userData: string, private readonly options: { transport?: Transport; network?: () => NetworkContext; verify?: (file: string) => Promise<string>; baselineVersion?: string; hasBaseline?: () => Promise<boolean> | boolean; baselinePath?: () => Promise<string | undefined>; platform?: NodeJS.Platform; arch?: string } = {}) {
    this.userData = path.resolve(userData)
    this.root = path.join(userData, 'managed-tools', 'yt-dlp')
    this.platform = options.platform ?? process.platform
    this.assetName = ytdlpReleaseAsset(this.platform, options.arch ?? process.arch)
    // Distinct Windows architecture names prevent cross-architecture manifest reuse.
    this.filename = this.platform === 'darwin' ? 'yt-dlp' : this.assetName ?? 'unsupported'
    this.transport = options.transport ?? createOfficialToolTransport({ network: options.network })
  }
  state(): ToolUpdateState { return { ...this.status, activeVersion: this.manifest.active?.version, previousVersion: this.manifest.previous?.version } }
  async egress(): Promise<ToolUpdateEgress> {
    return describeToolUpdateEgress(this.options.network?.() ?? networkContext())
  }
  private async safeRoot(create = false): Promise<string> {
    await assertContainedPath(this.userData, this.root)
    if (create) await mkdir(this.root, { recursive: true, mode: 0o700 })
    // macOS system parents may be aliases (/var -> /private/var); the app subtree may not.
    const canonicalUserData = await realpath(this.userData)
    const actual = await realpath(this.root)
    const expected = path.join(canonicalUserData, path.relative(this.userData, this.root))
    const rootStat = await lstat(this.root)
    if (!samePhysicalPath(actual, expected) || rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new UpdateError('storage')
    return actual
  }
  private isTransientValidationError(error: unknown): boolean {
    const errno = extractErrnoCode(error)
    if (!errno) return false
    if (TRANSIENT_VALIDATE_ERRNOS.has(errno)) return true
    // Windows AV/process sharing locks can surface as EPERM/EACCES on read, stat, or R_OK access checks.
    return this.platform === 'win32' && (errno === 'EPERM' || errno === 'EACCES')
  }
  private async validateEntry(e?: Entry): Promise<EntryValidation> {
    if (!e) return { status: 'invalid' }
    let file: string
    try {
      const canonicalRoot = await this.safeRoot()
      if (!this.assetName) return { status: 'invalid' }
      const dir = path.join(this.root, e.id)
      file = path.join(dir, this.filename)
      await assertContainedPath(this.userData, file)
      if ((await lstat(dir)).isSymbolicLink() || (await lstat(file)).isSymbolicLink()
        || !samePhysicalPath(await realpath(file), path.join(canonicalRoot, e.id, this.filename))) return { status: 'invalid' }
      const s = await stat(file)
      if (!s.isFile() || s.size <= 0 || s.size > MAX_EXE || await sha256File(file) !== e.sha256) return { status: 'invalid' }
      await access(file, this.platform === 'win32' ? constants.R_OK : constants.X_OK)
      return { status: 'ok', file }
    } catch (error) {
      return this.isTransientValidationError(error) ? { status: 'transient', cause: error } : { status: 'invalid' }
    }
  }
  private async effectiveBaselineVersion(): Promise<string | undefined> {
    const baseline = this.options.baselineVersion
    if (!baseline || !VERSION.test(baseline)) return undefined
    if (this.options.baselinePath) {
      try {
        const file = await this.options.baselinePath()
        if (!file) return undefined
        const s = await stat(file)
        if (!s.isFile() || s.size <= 0 || s.size > MAX_EXE) return undefined
        await access(file, this.platform === 'win32' ? constants.R_OK : constants.X_OK)
        // Always execute live verification so a later execution denial never silently masks a working managed binary.
        const version = await (this.options.verify ?? (target => toolVersion(target, true)))(file)
        return version === baseline ? baseline : undefined
      } catch { return undefined }
    }
    if (this.options.hasBaseline) {
      try {
        if (!await this.options.hasBaseline()) return undefined
      } catch { return undefined }
    }
    return baseline
  }
  private isSupersededByBaseline(version: string | undefined, baseline: string | undefined): boolean {
    return Boolean(version && baseline && VERSION.test(version) && VERSION.test(baseline) && compareToolVersions(version, baseline) <= 0)
  }
  private async pruneUnusedDirectories(manifest: Manifest): Promise<void> {
    try {
      const canonicalRoot = await this.safeRoot()
      const kept = new Set<string>()
      if (manifest.active?.id) kept.add(manifest.active.id)
      if (manifest.previous?.id) kept.add(manifest.previous.id)
      const names = await readdir(this.root)
      for (const name of names) {
        if (!ID.test(name) || kept.has(name)) continue
        const target = path.join(this.root, name)
        try {
          await assertContainedPath(this.userData, target)
          const entryStat = await lstat(target)
          if (entryStat.isSymbolicLink() || !entryStat.isDirectory()) continue
          if (!samePhysicalPath(await realpath(target), path.join(canonicalRoot, name))) continue
          await rm(target, { recursive: true, force: true })
        } catch { /* Ignore busy or unreadable old tool directories. */ }
      }
    } catch { /* Best-effort directory pruning never fails startup or update. */ }
  }
  private init(): Promise<void> {
    if (this.initialized) return this.initialized
    let loading!: Promise<void>
    loading = (async () => {
      try {
        await this.safeRoot()
        const file = path.join(this.root, 'active.json')
        if ((await lstat(file)).isSymbolicLink() || (await stat(file)).size > 4096) throw new UpdateError('storage')
        const handle = await open(file, 'r')
        let text: string
        try {
          const bytes = Buffer.alloc(4097)
          const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0)
          if (bytesRead > 4096) throw new UpdateError('storage')
          text = bytes.subarray(0, bytesRead).toString('utf8')
        } finally { await handle.close() }
        const m = parseManagedManifest(text)
        const [activeResult, previousResult] = await Promise.all([
          this.validateEntry(m.active),
          this.validateEntry(m.previous),
        ])
        const activeKept = activeResult.status !== 'invalid'
        const previousKept = previousResult.status !== 'invalid'
        const rawBaseline = this.options.baselineVersion
        // Never let a newer baseline evict or prune transiently locked entries.
        const needsBaseline = Boolean(
          (m.active && activeResult.status === 'ok' && this.isSupersededByBaseline(m.active.version, rawBaseline))
          || (m.previous && previousResult.status === 'ok' && this.isSupersededByBaseline(m.previous.version, rawBaseline)),
        )
        const baseline = needsBaseline ? await this.effectiveBaselineVersion() : undefined
        const activeSuperseded = Boolean(m.active && activeResult.status === 'ok' && this.isSupersededByBaseline(m.active.version, baseline))
        const previousSuperseded = Boolean(m.previous && previousResult.status === 'ok' && this.isSupersededByBaseline(m.previous.version, baseline))
        const nextActive = activeKept && !activeSuperseded
          ? m.active
          : m.active && activeResult.status === 'invalid' && previousKept && !previousSuperseded
            ? m.previous
            : undefined
        const nextPrevious = previousKept && !previousSuperseded && nextActive?.id !== m.previous?.id
          ? m.previous
          : undefined
        const candidateManifest: Manifest = { schema: 1, ...(nextActive ? { active: nextActive } : {}), ...(nextPrevious ? { previous: nextPrevious } : {}) }
        if (activeSuperseded || previousSuperseded) {
          const refineSuperseded = async (currentManifest: Manifest): Promise<Manifest> => {
            // Re-check superseded entries right before atomic rename so an entry locked during baseline verification or manifest write is not dropped.
            const [reActive, rePrevious] = await Promise.all([
              activeSuperseded && m.active && !currentManifest.active ? this.validateEntry(m.active) : Promise.resolve(activeResult),
              previousSuperseded && m.previous && currentManifest.previous?.id !== m.previous.id
                ? this.validateEntry(m.previous)
                : Promise.resolve(previousResult),
            ])
            const keepLockedActive = activeSuperseded && m.active && !currentManifest.active && reActive.status === 'transient'
              ? m.active
              : currentManifest.active
            const keepLockedPrevious = previousSuperseded && m.previous && currentManifest.previous?.id !== m.previous.id && rePrevious.status === 'transient'
              ? m.previous
              : currentManifest.previous
            if (keepLockedActive?.id === currentManifest.active?.id && keepLockedPrevious?.id === currentManifest.previous?.id) {
              return currentManifest
            }
            return {
              schema: 1,
              ...(keepLockedActive ? { active: keepLockedActive } : {}),
              ...(keepLockedPrevious && keepLockedPrevious.id !== keepLockedActive?.id ? { previous: keepLockedPrevious } : {}),
            }
          }
          try {
            await this.save(candidateManifest, undefined, refineSuperseded)
          } catch (saveError) {
            // Propagate transient manifest locks so init() does not cache an uncommitted manifest.
            if (this.isTransientValidationError(saveError)) throw saveError
            this.manifest = candidateManifest
          }
          if (activeSuperseded && this.manifest.active?.id !== m.active?.id) {
            this.status.message = '内置工具已是更新版本，已切换回内置工具'
          }
        } else {
          this.manifest = candidateManifest
          if (m.active && activeResult.status === 'invalid') {
            this.status.message = nextActive ? '已拒绝损坏的更新，回退到上一版本' : '已拒绝损坏的更新，使用内置工具'
          }
          await this.pruneUnusedDirectories(this.manifest)
        }
      } catch (error) {
        if (this.isTransientValidationError(error)) {
          // Never cache a transient manifest lock as an empty manifest; retry on the next operation.
          if (this.initialized === loading) this.initialized = undefined
          throw classifyStorageError(error)
        }
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.status.message = '更新记录无效，使用内置工具'
      }
    })()
    this.initialized = loading
    return loading
  }
  async activePath(): Promise<string | undefined> {
    try { await this.init() }
    catch (error) {
      if (error instanceof UpdateError && error.reason === 'file-locked') return undefined
      throw error
    }
    const snapshot = this.manifest
    if (!snapshot.active) return undefined
    const baseline = this.isSupersededByBaseline(snapshot.active.version, this.options.baselineVersion)
      ? await this.effectiveBaselineVersion()
      : undefined
    if (this.isSupersededByBaseline(snapshot.active.version, baseline)) return undefined
    const activeResult = await this.validateEntry(snapshot.active)
    if (activeResult.status === 'ok') return activeResult.file
    if (activeResult.status === 'transient') return undefined
    // If another operation is saving or already committed a newer manifest, never clobber it.
    if (this.savingManifest || this.manifest !== snapshot) {
      const current = this.manifest
      const currentBaseline = current.active && this.isSupersededByBaseline(current.active.version, this.options.baselineVersion)
        ? (baseline ?? await this.effectiveBaselineVersion())
        : baseline
      if (!current.active || this.isSupersededByBaseline(current.active.version, currentBaseline)) return undefined
      const currentResult = await this.validateEntry(current.active)
      if (currentResult.status === 'ok') return currentResult.file
      if (this.savingManifest && current.previous) {
        const currentPrevBaseline = this.isSupersededByBaseline(current.previous.version, this.options.baselineVersion)
          ? (currentBaseline ?? await this.effectiveBaselineVersion())
          : currentBaseline
        if (!this.isSupersededByBaseline(current.previous.version, currentPrevBaseline)) {
          const backup = await this.validateEntry(current.previous)
          return backup.status === 'ok' ? backup.file : undefined
        }
      }
      return undefined
    }
    const prevBaseline = snapshot.previous && this.isSupersededByBaseline(snapshot.previous.version, this.options.baselineVersion)
      ? (baseline ?? await this.effectiveBaselineVersion())
      : baseline
    const fallbackResult = snapshot.previous
      ? await this.validateEntry(snapshot.previous)
      : { status: 'invalid' as const }
    if (this.savingManifest || this.manifest !== snapshot) {
      const current = this.manifest
      const currentBaseline = current.active && this.isSupersededByBaseline(current.active.version, this.options.baselineVersion)
        ? (prevBaseline ?? await this.effectiveBaselineVersion())
        : prevBaseline
      if (!current.active || this.isSupersededByBaseline(current.active.version, currentBaseline)) return undefined
      const currentResult = await this.validateEntry(current.active)
      return currentResult.status === 'ok' ? currentResult.file : undefined
    }
    const prevSuperseded = Boolean(snapshot.previous && this.isSupersededByBaseline(snapshot.previous.version, prevBaseline))
    const fallbackFile = fallbackResult.status === 'ok' && !prevSuperseded ? fallbackResult.file : undefined
    if (fallbackResult.status === 'ok' && !prevSuperseded && snapshot.previous) {
      this.manifest = { schema: 1, active: snapshot.previous }
    } else if (fallbackResult.status === 'transient' && snapshot.previous) {
      // Preserve a transiently locked previous entry (never drop or prune it while locked).
      this.manifest = prevSuperseded
        ? { schema: 1, previous: snapshot.previous }
        : { schema: 1, active: snapshot.previous }
    } else {
      this.manifest = { schema: 1 }
    }
    this.status.message = fallbackFile ? '更新文件损坏，已回退上一版本' : '更新文件损坏，已回退内置工具'
    return fallbackFile
  }
  private async save(m: Manifest, signal?: AbortSignal, refineBeforeRename?: (current: Manifest) => Promise<Manifest>): Promise<void> {
    await this.safeRoot(true)
    const temporary = path.join(this.root, `manifest-${randomUUID()}.tmp`)
    this.savingManifest = true
    let committedManifest = m
    try {
      await writeFile(temporary, JSON.stringify(committedManifest) + '\n', { flag: 'wx', mode: 0o600 })
      if (refineBeforeRename) {
        for (let pass = 0; pass < 3; pass++) {
          const refined = await refineBeforeRename(committedManifest)
          if (refined === committedManifest) break
          committedManifest = refined
          await writeFile(temporary, JSON.stringify(committedManifest) + '\n', { mode: 0o600 })
        }
      }
      if (signal?.aborted) throw new UpdateError('cancelled')
      // Once the atomic rename starts, treat the update as committing so cancellation cannot falsify outcome.
      if (signal) this.committing = true
      await rename(temporary, path.join(this.root, 'active.json'))
      this.manifest = committedManifest
    } finally {
      this.savingManifest = false
      await rm(temporary, { force: true }).catch(() => {})
    }
    await this.pruneUnusedDirectories(committedManifest)
  }
  update(): Promise<ToolUpdateState> {
    if (this.flight) return this.flight
    const abort = new AbortController()
    this.abort = abort
    this.committing = false
    this.flight = this.performUpdate(abort.signal).finally(() => {
      if (this.abort === abort) this.abort = undefined
      this.committing = false
      this.flight = undefined
    })
    return this.flight
  }
  async cancel(): Promise<ToolUpdateState> {
    if (!this.abort || !this.flight) return this.state()
    if (!this.committing) this.abort.abort()
    await this.flight.catch(() => {})
    return this.state()
  }
  private async selectRetainedPrevious(baseline?: string): Promise<Entry | undefined> {
    const active = this.manifest.active
    const previous = this.manifest.previous
    if (active) {
      const check = await this.validateEntry(active)
      if (check.status === 'transient' || (check.status === 'ok' && !this.isSupersededByBaseline(active.version, baseline))) return active
    }
    if (previous) {
      const check = await this.validateEntry(previous)
      if (check.status === 'transient' || (check.status === 'ok' && !this.isSupersededByBaseline(previous.version, baseline))) return previous
    }
    return undefined
  }
  private async performUpdate(signal: AbortSignal): Promise<ToolUpdateState> {
    let temporary: string | undefined, promoted: string | undefined, committed = false
    const checkCancelled = () => { if (signal.aborted && !committed) throw new UpdateError('cancelled') }
    try {
      if (!this.assetName) throw new UpdateError('release')
      await this.init()
      await this.activePath()
      checkCancelled()
      this.status = { phase: 'checking', downloadedBytes: 0, totalBytes: 0, message: '正在检查 GitHub 官方稳定版…' }
      let info: ReturnType<typeof release>
      try { info = release(JSON.parse((await downloadBytes(API, MAX_JSON, this.transport, signal)).toString('utf8')), this.assetName) }
      catch (error) { if (error instanceof UpdateError) throw error; throw new UpdateError('release', { cause: error }) }
      checkCancelled()
      const baseline = await this.effectiveBaselineVersion()
      checkCancelled()
      const activeVer = this.manifest.active?.version
      const effectiveCurrent = activeVer && VERSION.test(activeVer) && baseline && VERSION.test(baseline)
        ? (compareToolVersions(activeVer, baseline) >= 0 ? activeVer : baseline)
        : (activeVer ?? baseline)
      if (effectiveCurrent && VERSION.test(effectiveCurrent) && compareToolVersions(info.version, effectiveCurrent) <= 0) {
        this.status = { ...this.status, phase: 'current', message: 'yt-dlp 已是最新可用版本' }
        return this.state()
      }
      const checksum = releaseChecksum((await downloadBytes(info.sums, MAX_SUMS, this.transport, signal)).toString('utf8'), this.assetName)
      checkCancelled()
      await this.safeRoot(true)
      temporary = path.join(this.root, `download-${randomUUID()}.tmp`)
      const file = await open(temporary, 'wx', 0o700)
      const hash = createHash('sha256')
      const startedAt = Date.now()
      let sampleAt = startedAt
      let sampleBytes = 0
      this.status = { phase: 'downloading', downloadedBytes: 0, totalBytes: info.size, bytesPerSecond: 0, downloadedVersion: info.version, message: '正在下载并校验…' }
      try {
        await officialDownload(info.exe, info.size, async bytes => {
          // FileHandle.write can be partial; writeFile with an open handle writes the complete chunk.
          try { await file.writeFile(bytes) } catch (error) { throw classifyStorageError(error) }
          hash.update(bytes)
          this.status.downloadedBytes += bytes.length
          const now = Date.now()
          const deltaMs = now - sampleAt
          if (deltaMs >= 300) {
            const instant = (this.status.downloadedBytes - sampleBytes) * 1000 / deltaMs
            this.status.bytesPerSecond = this.status.bytesPerSecond ? Math.round(this.status.bytesPerSecond * 0.6 + instant * 0.4) : Math.round(instant)
            sampleAt = now
            sampleBytes = this.status.downloadedBytes
          } else if (!this.status.bytesPerSecond && now > startedAt) {
            this.status.bytesPerSecond = Math.round(this.status.downloadedBytes * 1000 / (now - startedAt))
          }
        }, this.transport, signal)
        await file.sync()
      } finally { await file.close() }
      checkCancelled()
      if (this.status.downloadedBytes !== info.size || hash.digest('hex') !== checksum) throw new UpdateError('checksum')
      this.status = { phase: 'verifying', downloadedBytes: this.status.downloadedBytes, totalBytes: info.size, downloadedVersion: info.version, message: '下载校验通过，正在验证工具…' }
      // Windows needs the native executable extension for CreateProcess.
      // Short opaque directory names also avoid Windows CreateProcess MAX_PATH failures.
      const id = randomUUID()
      promoted = path.join(this.root, id)
      await mkdir(promoted, { mode: 0o700 })
      const executable = path.join(promoted, this.filename)
      await rename(temporary, executable)
      temporary = undefined
      if (this.platform !== 'win32') await chmod(executable, 0o700)
      let verified: string
      try { verified = await (this.options.verify ?? (file => toolVersion(file, true)))(executable) } catch (error) {
        const errno = extractErrnoCode(error)
        const locked = errno !== undefined && VERIFY_LOCK_ERRNOS.has(errno)
        throw new UpdateError('verification', {
          reason: locked ? 'file-locked' : 'verification',
          ...(locked ? { storageKind: 'locked' as const } : {}),
          cause: error,
        })
      }
      checkCancelled()
      if (verified !== info.version) throw new UpdateError('verification')
      if (await sha256File(executable) !== checksum) throw new UpdateError('checksum')
      try { await access(executable, this.platform === 'win32' ? constants.R_OK : constants.X_OK) } catch (error) {
        const errno = extractErrnoCode(error)
        const locked = errno !== undefined && VERIFY_LOCK_ERRNOS.has(errno)
        throw new UpdateError('verification', {
          reason: locked ? 'file-locked' : 'verification',
          ...(locked ? { storageKind: 'locked' as const } : {}),
          cause: error,
        })
      }
      checkCancelled()
      // Re-validate the retained rollback candidate right before saving and again right before atomic rename.
      this.savingManifest = true
      let previous: Entry | undefined
      try { previous = await this.selectRetainedPrevious() }
      catch (error) { this.savingManifest = false; throw error }
      const nextActiveEntry: Entry = { id, version: info.version, sha256: checksum }
      await this.save(
        { schema: 1, active: nextActiveEntry, ...(previous ? { previous } : {}) },
        signal,
        async (currentManifest) => {
          const refreshedPrevious = await this.selectRetainedPrevious()
          if (refreshedPrevious?.id === currentManifest.previous?.id) return currentManifest
          return { schema: 1, active: nextActiveEntry, ...(refreshedPrevious ? { previous: refreshedPrevious } : {}) }
        },
      )
      committed = true
      this.status = { phase: 'ready', downloadedBytes: info.size, totalBytes: info.size, downloadedVersion: info.version, message: `已更新至 ${info.version}，下次载入直播间生效` }
    } catch (error) {
      const priorTimeout = error instanceof UpdateError && error.reason === 'timeout'
      if (!committed && !priorTimeout && ((error instanceof UpdateError && error.code === 'cancelled') || signal.aborted)) {
        this.status = { phase: 'cancelled', downloadedBytes: 0, totalBytes: 0, message: messages.cancelled }
      } else {
        const classified = error instanceof UpdateError ? error : classifyStorageError(error)
        const failure = describeUpdateFailure(classified)
        this.status = {
          phase: 'error',
          downloadedBytes: this.status.downloadedBytes,
          totalBytes: this.status.totalBytes,
          ...(this.status.downloadedVersion ? { downloadedVersion: this.status.downloadedVersion } : {}),
          message: failure.message,
          errorReason: failure.reason,
          ...(failure.hint ? { errorHint: failure.hint } : {}),
          errorDetail: buildUpdateErrorDetail(classified),
        }
      }
    } finally {
      this.savingManifest = false
      if (temporary) await rm(temporary, { force: true }).catch(() => {})
      if (promoted && !committed) await rm(promoted, { recursive: true, force: true }).catch(() => {})
    }
    return this.state()
  }
  async restore(target: 'previous' | 'bundled'): Promise<ToolUpdateState> {
    if (this.flight) return { ...this.state(), message: messages.busy }
    const operation = (async () => {
      try {
        await this.init()
        if (target === 'previous') {
          const previous = this.manifest.previous
          const result = await this.validateEntry(previous)
          if (result.status === 'transient') throw classifyStorageError(result.cause)
          if (result.status !== 'ok' || !previous) throw new UpdateError('verification')
          const baseline = this.isSupersededByBaseline(previous.version, this.options.baselineVersion)
            ? await this.effectiveBaselineVersion()
            : undefined
          if (this.isSupersededByBaseline(previous.version, baseline)) {
            this.savingManifest = true
            try {
              const retainedPrevious = await this.selectRetainedPrevious(baseline)
              await this.save(
                { schema: 1, ...(retainedPrevious ? { previous: retainedPrevious } : {}) },
                undefined,
                async (currentManifest) => {
                  const refreshedPrevious = await this.selectRetainedPrevious(baseline)
                  if (refreshedPrevious?.id === currentManifest.previous?.id) return currentManifest
                  return { schema: 1, ...(refreshedPrevious ? { previous: refreshedPrevious } : {}) }
                },
              )
            } finally { this.savingManifest = false }
            this.status = { phase: 'restored', downloadedBytes: 0, totalBytes: 0, message: '内置工具已是更新版本，已切换回内置工具' }
            return this.state()
          }
          const retainCurrentActive = async (): Promise<Entry | undefined> => {
            const active = this.manifest.active
            if (!active || active.id === previous.id) return undefined
            const check = await this.validateEntry(active)
            return check.status !== 'invalid' ? active : undefined
          }
          this.savingManifest = true
          try {
            const retainedActive = await retainCurrentActive()
            await this.save(
              { schema: 1, active: previous, ...(retainedActive ? { previous: retainedActive } : {}) },
              undefined,
              async (currentManifest) => {
                const refreshedActive = await retainCurrentActive()
                if (refreshedActive?.id === currentManifest.previous?.id) return currentManifest
                return { schema: 1, active: previous, ...(refreshedActive ? { previous: refreshedActive } : {}) }
              },
            )
          } finally { this.savingManifest = false }
          this.status = { phase: 'restored', downloadedBytes: 0, totalBytes: 0, message: '已恢复所选版本，下次载入直播间生效' }
        } else {
          if (!this.manifest.active) {
            this.status = {
              phase: 'restored',
              downloadedBytes: 0,
              totalBytes: 0,
              message: this.manifest.previous ? '当前已使用内置版本，已保留历史版本可供恢复' : '当前已使用内置版本',
            }
            return this.state()
          }
          this.savingManifest = true
          try {
            const retainedPrevious = await this.selectRetainedPrevious()
            await this.save(
              { schema: 1, ...(retainedPrevious ? { previous: retainedPrevious } : {}) },
              undefined,
              async (currentManifest) => {
                const refreshedPrevious = await this.selectRetainedPrevious()
                if (refreshedPrevious?.id === currentManifest.previous?.id) return currentManifest
                return { schema: 1, ...(refreshedPrevious ? { previous: refreshedPrevious } : {}) }
              },
            )
          } finally { this.savingManifest = false }
          this.status = { phase: 'restored', downloadedBytes: 0, totalBytes: 0, message: '已恢复所选版本，下次载入直播间生效' }
        }
      } catch (error) {
        const classified = error instanceof UpdateError ? error : classifyStorageError(error)
        const failure = describeUpdateFailure(classified)
        this.status = {
          ...this.status,
          phase: 'error',
          message: failure.message,
          errorReason: failure.reason,
          ...(failure.hint ? { errorHint: failure.hint } : {}),
          errorDetail: buildUpdateErrorDetail(classified),
        }
      }
      return this.state()
    })()
    this.flight = operation.finally(() => { this.flight = undefined })
    return this.flight
  }
}
