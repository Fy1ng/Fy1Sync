import { createHash } from 'node:crypto'
import { lookup as dnsLookup } from 'node:dns/promises'
import { lstat, readdir, rm } from 'node:fs/promises'
import { isIP } from 'node:net'
import { cleanProxyEnvironment, networkContext, routeCandidates, withDirectRouteIpv4, withoutDirectRouteIpv4, type NetworkContext, type NetworkRoute } from '../server/networkPolicy'
import { localMediaAddress, localMediaHost } from '../server/mediaAccess'
import { DEFAULT_DIRECT_IPV4_PROBE_HOST, isDirectIpv4RetryableError, type DirectIpv4Controller } from '../server/directIpv4Probe'
import type { CaBundleLease, SystemCaController } from '../server/systemCa'
import { credentialedHttpsProxy, isYouTubePreferLowBitrateEnabled, mediaTlsPolicy, proxyUrlHasCredentials, type MediaNetworkOptions } from '../server/mediaNetworkOptions'
import { StreamFailureError, classifyFfmpegStderr, classifyNetworkFailure } from '../server/networkFailure'
import { diagnosticDetails } from '../server/errorDetails'
import { spawn, type ChildProcess } from 'node:child_process'
import path from 'node:path'
import { locateTool, locateYouTubePotProvider, type ToolSettings, type ToolContext, type YouTubePotProvider } from './toolLocator'
import { killProcessTree } from './bufferManager'
import { parseYouTubeUrl, youtubeAdaptiveFormats, youtubeFormats, youtubeSeparatedHlsFormats } from '../server/platforms/youtubeHelpers'
import { prepareScriptOnlyPotPlugin, type PrivatePotPlugin } from './potPlugin'
import { DIAGNOSTIC_CODES, type DiagnosticCode, type DiagnosticEvent, type DiagnosticFormatSummary } from './diagnosticContracts'
import { isProxyConnectFailure, markProxyConnectFailure } from '../server/proxyDispatcher'

// Keep the fields consumed by the selectors, without huge fragment/subtitle histories.
// yt-dlp's dictionary projection runs before the data reaches the bounded parent pipe.
export const YOUTUBE_METADATA_TEMPLATE = '{"metadata":%(.{id,is_live,live_status})j,"formats":%(formats.:.{format_id,url,protocol,height,fps,tbr,vcodec,acodec,ext,source_preference,language_preference})j}'
export const GENERIC_METADATA_TEMPLATE = '{"metadata":%(.{id,title,uploader,channel,extractor,extractor_key,webpage_url,is_live,live_status,url,manifest_url,ext,protocol,height,fps,tbr,vcodec,acodec,http_headers})j,"formats":%(formats.:.{format_id,format_note,url,manifest_url,protocol,height,width,fps,tbr,vcodec,acodec,ext,source_preference,language_preference,http_headers})j}'
const MAX_METADATA_BYTES = 16 * 1_048_576

/** Best-effort cleanup of legacy `fy1sync-ytdlp-*.conf` files left by earlier versions. */
export async function cleanupStaleYtDlpConfigs(configDir: string): Promise<void> {
  const stat = await lstat(configDir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return
  const entries = await readdir(configDir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  await Promise.all(entries.filter(entry => entry.isFile() && !entry.isSymbolicLink() && entry.name.startsWith('fy1sync-ytdlp-') && entry.name.endsWith('.conf'))
    .map(entry => rm(path.join(configDir, entry.name), { force: true })))
}

/** yt-dlp uses socks5h to keep destination DNS at the proxy. */
export function ytDlpProxyUrl(route: NetworkRoute): string {
  if (route.kind === 'direct') return ''
  if (route.kind === 'unsupported') throw new StreamFailureError({ stage: 'proxy', code: 'proxy-type-unsupported', message: '系统代理类型不受支持，请改用 HTTP 或 SOCKS5 代理' })
  try {
    const raw = route.proxyUrl ?? ''
    if (/[\s\x00-\x1f\x7f]/.test(raw)) throw new Error()
    const url = new URL(raw)
    if (route.kind === 'socks5') {
      if (url.protocol !== 'socks5:' && url.protocol !== 'socks5h:') throw new Error()
      url.protocol = 'socks5h:'
    } else if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error()
    if (/[\s\p{Cc}\u2028\u2029]/u.test(url.href)) throw new Error()
    // Normalize any raw C1 control characters (e.g. \u0085) via url.href so .conf never contains raw control bytes.
    return route.kind === 'socks5' || /[\p{Cc}\u2028\u2029]/u.test(raw) ? url.href : raw
  } catch { throw new StreamFailureError({ stage: 'proxy', code: 'proxy-type-unsupported', message: '系统代理地址无效，请检查代理设置' }) }
}

/** Only explicit proxy connection failures allow trying the next PAC candidate. */
export function ytDlpProxyConnectionFailure(stderr: string): boolean {
  if (/HTTP (?:Error|error|status)\s*[45]\d{2}|HTTP\/\d(?:\.\d)?\s+[45]\d{2}|407|authenticat|certificate|cert verify|TLS|SSL|sign.?in|log.?in|not a bot/i.test(stderr)) return false
  return /(?:unable|failed|cannot|could not) to connect to (?:the )?proxy|ProxyConnectionError|proxy connection (?:failed|refused|timed out)|SOCKS.{0,160}(?:connection refused|timed out|failed to establish a new connection)/i.test(stderr)
}

export function ytDlpProxyConnectionError(detail?: unknown): StreamFailureError {
  const error = new StreamFailureError({ stage: 'proxy', code: 'proxy-unreachable', message: '代理不可达，请检查系统代理',
    ...(detail === undefined ? {} : { detail: diagnosticDetails(detail) }) })
  markProxyConnectFailure(error)
  return error
}

export interface YoutubeCookieControls {
  invalidate(): void
  sync(): { hadAuth: boolean; hasAuth: boolean; stale?: boolean }
  reset?(): void
  checkpoint?(): (options?: { keep?: boolean; allowAuthLoss?: boolean }) => void
  setAllowAuthLoss?(allowed: boolean): void
  signal?: AbortSignal
}

export interface YoutubeCookieAccess {
  withTemporaryCookies<T>(platform: 'youtube', callback: (path?: string, controls?: YoutubeCookieControls) => Promise<T>, signal?: AbortSignal): Promise<T>
}

/** Main-process-only extraction provenance attached via WeakMap (never serialized or sent over IPC). */
export interface YouTubeExtractionBinding {
  extractionUrl: string
  /** Non-null only when extraction succeeded on a single deterministic route candidate (no failover chain). */
  extractionRouteKey: string | null
  credentialed: boolean
  authSignal?: AbortSignal
  authReliable: boolean
  cookiesInvalidated: boolean
  adaptiveAttempted: boolean
  ipv4Preferred: boolean
  ipv4Strict: boolean
}

const youtubeExtractionBindings = new WeakMap<object, YouTubeExtractionBinding>()

export function getYouTubeExtractionBinding(info: unknown): YouTubeExtractionBinding | undefined {
  return info !== null && typeof info === 'object' ? youtubeExtractionBindings.get(info) : undefined
}

/** Digest a deterministic single-candidate route; returns null for multi-candidate failover chains. */
export function youtubeSingleRouteDigest(route: NetworkRoute): string | null {
  const candidates = routeCandidates(route)
  if (candidates.length !== 1) return null
  const sole = candidates[0]!
  if (sole.kind === 'unsupported') return null
  const ipv4 = sole.kind === 'direct' && sole.ipFamily === 4 ? (sole.ipFamilyStrict ? 'ipv4-strict' : 'ipv4-auto') : ''
  return createHash('sha256')
    .update(JSON.stringify(ipv4 ? [sole.kind, sole.proxyUrl ?? '', sole.reason ?? '', ipv4] : [sole.kind, sole.proxyUrl ?? '', sole.reason ?? '']))
    .digest('hex')
}

export interface YtDlpDiagnostic extends Omit<DiagnosticEvent, 'at'> {}
type DiagnosticContext = {
  emit: (event: Omit<YtDlpDiagnostic, 'extractionId'>) => void
  media?: Readonly<MediaNetworkOptions>
  credentialed?: boolean
  onCookiesInvalidated?: (failed: boolean) => void
  cookiesInvalidated?: () => boolean
  signal?: AbortSignal
  sourceUrl?: string
  tlsVerified?: { active: boolean }
}
type ChildStage = 'hls' | 'hls-fallback' | 'adaptive' | 'huya' | 'generic'
type YtDlpPlatform = 'youtube' | 'huya' | 'generic'
const YOUTUBE_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be', 'www.youtu.be'])
const fixedCodes = new Set<string>(DIAGNOSTIC_CODES)

/** Strict URL/domain allowlist so non-YouTube URLs can never enter the credentialed YouTube branch. */
export function classifyYtDlpTarget(rawUrl: string): 'youtube' | 'huya' | null {
  if (typeof rawUrl !== 'string' || /[\x00-\x1f\x7f]/.test(rawUrl)) return null
  let parsed: URL
  try { parsed = new URL(rawUrl) } catch { return null }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) return null
  const host = parsed.hostname.toLowerCase()
  if (host === 'www.huya.com' && !parsed.search && !parsed.hash && /^\/[1-9]\d{0,15}$/.test(parsed.pathname)) return 'huya'
  if (YOUTUBE_HOSTS.has(host) && parseYouTubeUrl(rawUrl) !== null) return 'youtube'
  return null
}

/** Public HTTP(S) allowlist for strictly anonymous generic yt-dlp fallback (blocks credentials and local/private hosts). */
export function classifyYtDlpGenericTarget(rawUrl: string): 'generic' | null {
  if (typeof rawUrl !== 'string' || !rawUrl || rawUrl.length > 8192 || /[\x00-\x1f\x7f]/.test(rawUrl)) return null
  let parsed: URL
  try { parsed = new URL(rawUrl) } catch { return null }
  if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username || parsed.password) return null
  const host = parsed.hostname.toLowerCase()
  if (!host || localMediaHost(host)) return null
  return 'generic'
}

function destroyChildStdio(child: ChildProcess): void {
  try { (child.stdin as { destroy?: () => void } | null)?.destroy?.() } catch { /* Ignore mock streams. */ }
  try { (child.stdout as { destroy?: () => void } | null)?.destroy?.() } catch { /* Ignore mock streams. */ }
  try { (child.stderr as { destroy?: () => void } | null)?.destroy?.() } catch { /* Ignore mock streams. */ }
}

function fixedCode(value: unknown, fallback: DiagnosticCode): DiagnosticCode {
  return typeof value === 'string' && (fixedCodes.has(value) || /^http-[45]\d{2}$/.test(value)) ? value as DiagnosticCode : fallback
}

function errorCode(error: unknown, fallback: DiagnosticCode): DiagnosticCode {
  if (error instanceof StreamFailureError) return fixedCode(error.failure.code, fallback)
  return error && typeof error === 'object' && 'code' in error ? fixedCode(error.code, fallback) : fallback
}

function heights(values: unknown[]): number[] {
  return [...new Set(values.filter((height): height is number => Number.isSafeInteger(height) && Number(height) > 0 && Number(height) <= 16384))]
    .sort((a, b) => b - a).slice(0, 16)
}

/** Reduce untrusted metadata to counters before passing anything to diagnostic observers. */
function formatSummary(info: { formats: unknown[] }, huya: boolean): DiagnosticFormatSummary {
  const summary: DiagnosticFormatSummary = { total: info.formats.length,
    protocols: { hls: 0, https: 0, dash: 0, other: 0 },
    videoCodecs: { h264: 0, vp9: 0, av1: 0, none: 0, other: 0 },
    audioCodecs: { aac: 0, opus: 0, none: 0, other: 0 }, muxedHls: 0, adaptivePairs: 0 }
  for (const raw of info.formats) {
    const item = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {}
    const protocol = typeof item.protocol === 'string' ? item.protocol : ''
    summary.protocols[/^m3u8(?:_native)?$/.test(protocol) ? 'hls' : protocol === 'https' ? 'https'
      : protocol === 'http_dash_segments' ? 'dash' : 'other']++
    const video = typeof item.vcodec === 'string' ? item.vcodec : ''
    summary.videoCodecs[/^(?:avc1|h264)/i.test(video) ? 'h264' : /^vp0?9(?:\.|$)/i.test(video) ? 'vp9'
      : /^av01(?:\.|$)/i.test(video) ? 'av1' : video === 'none' ? 'none' : 'other']++
    const audio = typeof item.acodec === 'string' ? item.acodec : ''
    summary.audioCodecs[/^(?:mp4a|aac)/i.test(audio) ? 'aac' : /^opus(?:\.|$)/i.test(audio) ? 'opus' : audio === 'none' ? 'none' : 'other']++
  }
  if (!huya) { summary.muxedHls = youtubeFormats(info).length; summary.adaptivePairs = youtubeAdaptiveFormats(info, 0).length }
  return summary
}

/** This is evidence of a returned token-bearing media URL, not proof that a provider process ran. */
function observedToken(formats: unknown[]): boolean {
  return formats.some(raw => {
    const item = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {}
    if (typeof item.url !== 'string') return false
    try {
      const url = new URL(item.url)
      return url.protocol === 'https:' && !url.username && !url.password && !url.port
        && /^(?:[a-z0-9-]+\.)+googlevideo\.com$/i.test(url.hostname) && url.pathname === '/videoplayback'
        && Boolean(url.searchParams.get('pot'))
    } catch { return false }
  })
}

/** Classify diagnostics without retaining paths, cookies, tokens or upstream URLs. */
function warningCodes(stderr: string): NonNullable<YtDlpDiagnostic['warnings']> {
  return [
    [/sign in|not a bot|login|required|members.only|private video|cookies are no longer valid/i, 'authentication'],
    [/po.?token|pot provider|bgutil/i, 'token-provider'],
    [/javascript|js challenge|challenge solver|js runtime/i, 'javascript-runtime'],
    [/timed?\s*out|timeout|connection|unable to download|HTTP Error/i, 'network'],
    [/no.*formats|requested format|only images/i, 'formats-unavailable'],
    [/no module|cannot find module|module.not.found|ENOENT/i, 'runtime-dependency'],
  ].flatMap(([pattern, code]) => (pattern as RegExp).test(stderr) ? [code as NonNullable<YtDlpDiagnostic['warnings']>[number]] : [])
}

function youtubeCookiesInvalidated(stderr: string): boolean {
  return /cookies are no longer valid|likely been rotated in the browser/i.test(stderr)
}

function isCookiesInvalidatedError(error: unknown): boolean {
  return (error instanceof Error && error.message === 'YouTube cookies invalidated')
    || Boolean(error && typeof error === 'object' && 'code' in error && (error as { code?: unknown }).code === 'cookies-invalidated')
}

const NON_AUTH_YOUTUBE_CODES = new Set<DiagnosticCode>([
  'not-live',
  'geo-restricted',
  'private',
])

const AUTH_REFUSAL_YOUTUBE_CODES = new Set<DiagnosticCode>([
  'cookies-invalidated',
  'bot-check',
  'sign-in',
  'members-only',
  'age-restricted',
])

const NON_FALLBACK_CODES = new Set<DiagnosticCode>([
  'timeout',
  'cancelled',
  'output-limit',
  'spawn-failed',
  'runtime-unavailable',
  'cookies-invalidated',
  'not-live',
  'members-only',
  'age-restricted',
  'geo-restricted',
  'private',
])

/** Skip plain fallback when the failure is deterministic, transport-level, or already timed out/cancelled. */
function shouldSkipPlainFallback(error: unknown): boolean {
  if (error instanceof StreamFailureError || isProxyConnectFailure(error) || isCookiesInvalidatedError(error)) return true
  if (error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string') {
    return NON_FALLBACK_CODES.has((error as { code: DiagnosticCode }).code)
  }
  return false
}

function isLiveMetadata(info: unknown): boolean {
  const metadata = info && typeof info === 'object' ? info as Record<string, unknown> : null
  return Boolean(metadata && metadata.is_live === true
    && (typeof metadata.live_status !== 'string' || metadata.live_status === 'is_live')
    && typeof metadata.id === 'string' && /^[a-zA-Z0-9_-]{11}$/.test(metadata.id))
}

function youtubeFailureCode(stderr: string): DiagnosticCode {
  if (/age.restricted|confirm your age/i.test(stderr)) return 'age-restricted'
  if (/not a bot/i.test(stderr)) return 'bot-check'
  if (/members.only/i.test(stderr)) return 'members-only'
  if (/geo.restricted|available in your country|available from your location/i.test(stderr)) return 'geo-restricted'
  if (/private video/i.test(stderr)) return 'private'
  if (/sign.?in|log.?in|authentication required/i.test(stderr)) return 'sign-in'
  if (/not (?:currently )?live|recording is not available|live (?:event|stream) (?:has ended|will begin)|not broadcasting/i.test(stderr)) return 'not-live'
  return 'extractor-failed'
}

/**
 * A fixed label for why YouTube refused the run. The distinctions matter to the UI (a sign-in
 * can lift a bot check, a region cannot be lifted), so they must not collapse into one message.
 * youtube.ts maps these labels to user wording; the extractor's own text is never returned.
 */
function youtubeFailureLabel(stderr: string): string {
  if (/age.restricted|confirm your age/i.test(stderr)) return 'YouTube age restricted'
  if (/not a bot/i.test(stderr)) return 'YouTube bot check'
  if (/members.only/i.test(stderr)) return 'YouTube members only'
  if (/geo.restricted|available in your country|available from your location/i.test(stderr)) return 'YouTube geo restricted'
  if (/private video/i.test(stderr)) return 'YouTube private video'
  if (/sign.?in|log.?in|authentication required/i.test(stderr)) return 'YouTube sign in required'
  if (/not (?:currently )?live|recording is not available|live (?:event|stream) (?:has ended|will begin)|not broadcasting/i.test(stderr)) return 'YouTube not currently live'
  return 'YouTube 取流失败，请检查直播状态和网络'
}

function fatalStderr(stderr: string): string {
  const errors = stderr.split(/\r?\n/).filter(line => /^\s*ERROR:/i.test(line)).join('\n')
  return errors || stderr
}

function isTlsCertificateFailure(error: unknown): boolean {
  return error instanceof StreamFailureError && error.failure.code === 'tls-certificate'
}

/** Captured metadata is private and bounded; stderr is classified, never returned. */
export class YtDlpRunner {
  private readonly children = new Set<ChildProcess>()
  private readonly activeStops = new Map<ChildProcess, () => void>()
  private readonly pending = new Set<Promise<unknown>>()
  private readonly terminations = new WeakMap<ChildProcess, Promise<void>>()
  private readonly disposeController = new AbortController()
  private extractionSequence = 0
  private disposed = false
  constructor(private readonly options: {
    electronPath: string
    networkRuntimePath: string
    cookies: YoutubeCookieAccess
    settings?: ToolSettings
    toolContext?: ToolContext
    env?: NodeJS.ProcessEnv
    spawn?: typeof spawn
    timeoutMs?: number
    killTree?: (child: ChildProcess) => Promise<void>
    diagnostic?: (event: YtDlpDiagnostic) => void
    directIpv4?: DirectIpv4Controller
    systemCa?: SystemCaController
    resolveDns?: (hostname: string) => Promise<string[]>
  }) {}

  async resolve(
    url: string,
    adaptive = true,
    network?: NetworkContext,
    diagnostic?: (event: YtDlpDiagnostic) => void,
    options?: { readonly allowGenericAnonymous?: boolean },
  ): Promise<unknown> {
    const extractionId = ++this.extractionSequence
    const observers = new Set([this.options.diagnostic, diagnostic])
    const allowGeneric = options?.allowGenericAnonymous === true
    const target: YtDlpPlatform | null = allowGeneric
      ? classifyYtDlpGenericTarget(url)
      : classifyYtDlpTarget(url)
    const resolvedNetwork = network ?? (target ? networkContext(target === 'generic' ? null : target) : undefined)
    const context: DiagnosticContext = { media: resolvedNetwork?.media, signal: resolvedNetwork?.signal, sourceUrl: url, emit: event => {
      // Observers are isolated from both the acquisition and each other's mutable copies.
      for (const observer of observers) {
        try { observer?.(structuredClone({ ...event, extractionId })) } catch { /* Diagnostics must not affect extraction. */ }
      }
    } }
    context.emit({ stage: 'resolve', status: 'started', adaptive: allowGeneric ? false : adaptive })
    if (!target || !resolvedNetwork) {
      const error = new StreamFailureError({
        stage: 'resolve',
        code: 'host-not-allowed',
        message: allowGeneric ? '该链接地址不允许通过通用匿名模式提取' : '媒体域名未获允许',
      })
      context.emit({ stage: 'resolve', status: 'failed', code: errorCode(error, 'extractor-failed') })
      throw error
    }
    const operation = this.run(url, target, allowGeneric ? false : adaptive, resolvedNetwork, context)
    this.pending.add(operation)
    try {
      const result = await operation
      if (this.disposed || context.signal?.aborted) throw Object.assign(new Error('yt-dlp 超时或已取消'), { code: 'cancelled' })
      context.emit({ stage: 'resolve', status: 'resolved' })
      return result
    } catch (error) {
      const cancelled = this.disposed || Boolean(context.signal?.aborted) || errorCode(error, 'extractor-failed') === 'cancelled'
      context.emit({ stage: 'resolve', status: cancelled ? 'cancelled' : 'failed', code: cancelled ? 'cancelled' : errorCode(error, 'extractor-failed') })
      throw error
    } finally { this.pending.delete(operation) }
  }

  private async run(url: string, target: YtDlpPlatform, adaptive: boolean, network: NetworkContext, context: DiagnosticContext): Promise<unknown> {
    if (this.disposed) throw new Error('取流服务已关闭')
    if (context.signal?.aborted) throw Object.assign(new Error('yt-dlp 超时或已取消'), { code: 'cancelled' })
    // Capture cache generations BEFORE any async route lookup or probe so concurrent invalidate() is always observed.
    const ipv4Gen = this.options.directIpv4?.currentGeneration()
    const caGen = this.options.systemCa?.currentGeneration()
    context.emit({ stage: 'route', status: 'started' })
    let route: Awaited<ReturnType<NetworkContext['route']>>
    try { route = await raceAbort(network.route(url), context.signal) }
    catch (error) {
      if (this.disposed || context.signal?.aborted || errorCode(error, 'proxy-failed') === 'cancelled') {
        context.emit({ stage: 'route', status: 'cancelled', code: 'cancelled' })
      } else {
        context.emit({ stage: 'route', status: 'failed', route: 'unknown', routeReason: 'proxy-resolution-failed',
          code: fixedCode(classifyNetworkFailure(error, 'proxy').code, 'proxy-failed') })
      }
      throw error
    }
    const candidates = routeCandidates(route)
    for (let index = 0; index < candidates.length; index++) {
      if (this.disposed || context.signal?.aborted) throw Object.assign(new Error('yt-dlp 超时或已取消'), { code: 'cancelled' })
      const candidate = candidates[index]!
      if (candidate.kind === 'unsupported' && index + 1 < candidates.length) continue
      context.emit({ stage: 'route', status: candidate.kind === 'unsupported' ? 'failed' : 'resolved', route: candidate.kind,
        ...(candidate.reason ? { routeReason: candidate.reason } : {}) })
      const proxyUrl = ytDlpProxyUrl(candidate)
      let forceIpv4 = false
      let ipv4Strict = false
      let fromAutoPreference = false
      if (target === 'youtube' && candidate.kind === 'direct') {
        const probeHost = URL.parse(url)?.hostname || DEFAULT_DIRECT_IPV4_PROBE_HOST
        const ipv4GenCurrent = !this.options.directIpv4 || this.options.directIpv4.currentGeneration() === ipv4Gen
        if (context.media?.youtubeForceIpv4 || candidate.ipFamilyStrict) {
          forceIpv4 = true
          ipv4Strict = true
        } else if (ipv4GenCurrent && (candidate.ipFamily === 4 || this.options.directIpv4?.isPreferred())) {
          if (this.options.directIpv4) {
            const hasIpv4 = await raceAbort(this.options.directIpv4.hasIpv4Address(probeHost, context.signal), context.signal).catch(lookupError => {
              if (this.disposed || context.signal?.aborted) throw lookupError
              return false
            })
            if (hasIpv4) {
              forceIpv4 = true
              fromAutoPreference = true
            } else if (ipv4Gen !== undefined) {
              this.options.directIpv4.invalidate(ipv4Gen)
            }
          } else {
            forceIpv4 = true
            fromAutoPreference = true
          }
        } else if (ipv4GenCurrent && this.options.directIpv4) {
          const probedIpv4 = await raceAbort(this.options.directIpv4.probe(probeHost, context.signal), context.signal)
          if (probedIpv4) {
            forceIpv4 = true
            fromAutoPreference = true
          }
        }
      }
      const routeKeyFor = (useIpv4: boolean, strict: boolean): string | null => {
        if (candidates.length !== 1 || index !== 0) return null
        return youtubeSingleRouteDigest(useIpv4 ? withDirectRouteIpv4(route, strict) : withoutDirectRouteIpv4(route))
      }
      const initialUseSystemCa = Boolean(this.options.systemCa?.isPreferred())
      let useSystemCa = initialUseSystemCa
      let triedCaFallback = false
      const persistSystemCaOutcome = (verified: boolean) => {
        if (!verified || !this.options.systemCa || useSystemCa === initialUseSystemCa) return
        if (useSystemCa) this.options.systemCa.markPreferred(caGen)
        else this.options.systemCa.invalidate(caGen)
      }
      const runWithSystemCaFallback = async (useIpv4: boolean, strict: boolean): Promise<unknown> => {
        const tlsVerified = { active: false }
        const attemptContext: DiagnosticContext = { ...context, tlsVerified }
        try {
          const result = await this.runOnRoute(url, target, adaptive, proxyUrl, attemptContext, routeKeyFor(useIpv4, strict), useIpv4, strict, useSystemCa)
          persistSystemCaOutcome(tlsVerified.active)
          return result
        } catch (error) {
          if (!triedCaFallback && tlsVerified.active && this.options.systemCa && !this.disposed && !context.signal?.aborted
            && isTlsCertificateFailure(error)) {
            triedCaFallback = true
            // Update active CA mode BEFORE retrying so any subsequent IPv4 fallback retains the switched CA store.
            useSystemCa = !useSystemCa
            const retryTlsVerified = { active: false }
            const recovered = await this.runOnRoute(
              url, target, adaptive, proxyUrl, { ...context, tlsVerified: retryTlsVerified },
              routeKeyFor(useIpv4, strict), useIpv4, strict, useSystemCa,
            )
            persistSystemCaOutcome(retryTlsVerified.active)
            return recovered
          }
          throw error
        }
      }
      try {
        return await runWithSystemCaFallback(forceIpv4, ipv4Strict)
      } catch (error) {
        if (target === 'youtube' && candidate.kind === 'direct' && this.options.directIpv4
          && !this.disposed && !context.signal?.aborted && isDirectIpv4RetryableError(error)) {
          if (!forceIpv4) {
            const retryHost = URL.parse(url)?.hostname || DEFAULT_DIRECT_IPV4_PROBE_HOST
            const hasIpv4 = await raceAbort(this.options.directIpv4.hasIpv4Address(retryHost, context.signal), context.signal).catch(lookupError => {
              if (this.disposed || context.signal?.aborted) throw lookupError
              return false
            })
            if (hasIpv4 && !this.disposed && !context.signal?.aborted) {
              const recovered = await runWithSystemCaFallback(true, false)
              this.options.directIpv4.markPreferred(ipv4Gen)
              return recovered
            }
          } else if (fromAutoPreference && !ipv4Strict) {
            if (ipv4Gen !== undefined) this.options.directIpv4.invalidate(ipv4Gen)
            return await runWithSystemCaFallback(false, false)
          }
        }
        if (this.disposed || context.signal?.aborted
          || candidate.kind === 'direct' || candidate.kind === 'unsupported' || index + 1 === candidates.length
          || !isProxyConnectFailure(error)) throw error
      }
    }
    throw new StreamFailureError({ stage: 'proxy', code: 'proxy-type-unsupported', message: '系统代理没有可用的出网方式' })
  }

  private async runOnRoute(
    url: string,
    target: YtDlpPlatform,
    adaptive: boolean,
    proxyUrl: string,
    context: DiagnosticContext,
    extractionRouteKey: string | null,
    forceIpv4 = false,
    ipv4Strict = false,
    useSystemCa = false,
  ): Promise<unknown> {
    const applyForceIpv4 = target === 'youtube' && forceIpv4 && !proxyUrl
    const executable = await locateTool('yt-dlp', this.options.settings, this.options.env, this.options.toolContext)
    if (target === 'huya') {
      // Huya's last-resort extractor is anonymous and never loads YouTube cookies,
      // PO providers, external plugins or JavaScript runtimes. Reuse the bounded pipe.
      return this.runChild(executable, [
        '--ignore-config', '--no-cache-dir', '--no-playlist', '--no-progress',
        '--socket-timeout', '20', '--retries', '1', '--extractor-retries', '1',
        '--no-plugin-dirs', '--no-js-runtimes', '--no-remote-components',
        '--skip-download', '--print', YOUTUBE_METADATA_TEMPLATE, '--', url,
      ], 'huya', proxyUrl, context, false, useSystemCa)
    }
    if (target === 'generic') {
      // Generic anonymous extractor: zero cookies, zero PO providers, zero JS runtimes,
      // and on direct routes refuses hostnames that resolve to loopback/LAN/private IPs.
      if (!proxyUrl) {
        const hostname = new URL(url).hostname.replace(/^\[|\]$/g, '')
        if (!isIP(hostname)) {
          const resolveFn = this.options.resolveDns
            ?? (async (host: string) => (await dnsLookup(host, { all: true })).map(entry => entry.address))
          const addresses = await raceAbort(resolveFn(hostname), context.signal).catch((error) => {
            if (this.disposed || context.signal?.aborted) throw error
            throw new StreamFailureError({ stage: 'connect', code: 'dns-failed', message: '域名解析失败，请检查网络连接' })
          })
          if (!addresses.length || addresses.some(localMediaAddress)) {
            throw new StreamFailureError({
              stage: 'resolve',
              code: 'host-not-allowed',
              message: '目标地址解析到了本机或局域网地址，已拒绝通过通用匿名模式提取',
            })
          }
        }
      }
      return this.runChild(executable, [
        '--ignore-config', '--no-cookies', '--no-cache-dir', '--no-playlist', '--no-progress',
        '--socket-timeout', '20', '--retries', '1', '--extractor-retries', '1',
        '--no-plugin-dirs', '--no-js-runtimes', '--no-remote-components',
        '--skip-download', '--print', GENERIC_METADATA_TEMPLATE, '--', url,
      ], 'generic', proxyUrl, context, false, useSystemCa)
    }
    const provider = adaptive ? await locateYouTubePotProvider(this.options.env, this.options.toolContext) : undefined
    context.emit({ stage: 'provider', status: !adaptive ? 'skipped' : provider ? 'available' : 'unavailable',
      providerConfigured: Boolean(provider), providerOutcome: adaptive && provider ? 'unconfirmed' : 'not-requested' })
    const runSignal = context.signal
      ? AbortSignal.any([context.signal, this.disposeController.signal])
      : this.disposeController.signal
    try {
      return await this.options.cookies.withTemporaryCookies('youtube', async (cookiePath, controls) => {
        let invalidated = false
        const markInvalidated = () => {
          invalidated = true
          controls?.invalidate()
        }
        const activeSignal = controls?.signal
          ? AbortSignal.any([runSignal, controls.signal])
          : runSignal
        context = {
          ...context,
          signal: activeSignal,
          credentialed: Boolean(cookiePath),
          // Only a failed primary extraction may explicitly strip local authentication.
          onCookiesInvalidated: (failed) => { if (failed) markInvalidated() },
          cookiesInvalidated: () => invalidated,
        }
        if (this.disposed) throw new Error('取流服务已关闭')
        if (context.signal?.aborted) throw Object.assign(new Error('yt-dlp 超时或已取消'), { code: 'cancelled' })
        // Fail closed against accidental auth loss: only an explicit primary auth refusal may strip LOGIN_INFO.
        controls?.setAllowAuthLoss?.(false)
        let primarySucceeded = false
        let primaryCheckpoint = controls?.checkpoint?.()
        const protectPrimaryAuthAfterSuccess = () => {
          primarySucceeded = true
          // If yt-dlp exited 0 after stripping LOGIN_INFO from the temp file, restore pre-run auth
          // before entering supplementary clients or committing on exit.
          primaryCheckpoint?.({ keep: true, allowAuthLoss: false })
          primaryCheckpoint = controls?.checkpoint?.()
        }
        const args = [
          '--ignore-config', '--no-cache-dir', '--no-playlist', '--no-progress',
          '--socket-timeout', '20', '--retries', '1', '--extractor-retries', '1',
          '--no-plugin-dirs', '--no-js-runtimes', '--js-runtimes', `node:${this.options.electronPath}`,
          '--no-remote-components', '--skip-download', '--print', YOUTUBE_METADATA_TEMPLATE,
          ...(cookiePath ? ['--cookies', cookiePath] : []), '--', url,
        ]
        const bindResult = (result: unknown, adaptiveAttempted: boolean): unknown => {
          if (result !== null && typeof result === 'object') {
            youtubeExtractionBindings.set(result, {
              extractionUrl: url,
              extractionRouteKey,
              credentialed: Boolean(cookiePath),
              authSignal: controls?.signal,
              authReliable: !cookiePath || Boolean(controls?.signal),
              cookiesInvalidated: invalidated,
              adaptiveAttempted,
              ipv4Preferred: applyForceIpv4,
              ipv4Strict: applyForceIpv4 && ipv4Strict,
            })
          }
          return result
        }
        try {
          if (provider) {
            let plugin: PrivatePotPlugin | undefined
            try {
              plugin = await prepareScriptOnlyPotPlugin(provider.pluginDir)
              context.emit({ stage: 'provider', status: 'prepared', client: 'default', providerConfigured: true, providerOutcome: 'unconfirmed' })
              const providerArgs = [
                '--plugin-dirs', plugin.pluginDir,
                '--extractor-args', `youtubepot-bgutilscript:server_home=${provider.serverHome}`,
              ]
              // Default clients can return both HLS and adaptive pairs in one extraction.
              // Keep the web-only compatibility retry for clients that still omit the pairs.
              const extract = (client: 'default' | 'web', stage: ChildStage, childContext: DiagnosticContext = context) => this.runChild(executable,
                [...args.slice(0, -2), ...providerArgs, '--extractor-args', `youtube:player_client=${client};formats=incomplete`, ...args.slice(-2)],
                stage, proxyUrl, childContext, applyForceIpv4, useSystemCa)
              let info: unknown
              let providerFailed = false
              let supplementaryFailed = false
              try { info = await extract('default', 'hls') } catch (error) {
                if (shouldSkipPlainFallback(error) || invalidated) throw error
                if (this.disposed || context.signal?.aborted) throw Object.assign(new Error('yt-dlp 超时或已取消'), { code: 'cancelled' })
                // Rebuild temporary cookies in case the failed/killed run left them truncated.
                controls?.reset?.()
                primaryCheckpoint = controls?.checkpoint?.()
                // A broken provider must not disable the plain, cookie-aware HLS path.
                providerFailed = true
                info = await this.runChild(executable, args, 'hls', proxyUrl, context, applyForceIpv4, useSystemCa)
              }
              protectPrimaryAuthAfterSuccess()
              if (!providerFailed && isLiveMetadata(info) && !youtubeAdaptiveFormats(info, 0).length) {
                if (this.disposed || context.signal?.aborted) throw Object.assign(new Error('yt-dlp 超时或已取消'), { code: 'cancelled' })
                const hasPlayableHls = youtubeFormats(info).length > 0 || youtubeSeparatedHlsFormats(info, 0).length > 0
                // Supplementary web extraction is best-effort for higher qualities:
                // never let its failure or cookie warning invalidate an already-succeeded stream.
                const finishCheckpoint = controls?.checkpoint?.()
                let supplementaryInvalidated = false
                const supplementaryContext: DiagnosticContext = {
                  ...context,
                  onCookiesInvalidated: () => { supplementaryInvalidated = true },
                  cookiesInvalidated: () => supplementaryInvalidated,
                }
                try {
                  const adaptiveInfo = await extract('web', 'adaptive', supplementaryContext)
                  finishCheckpoint?.({ keep: !supplementaryInvalidated, allowAuthLoss: false })
                  info = mergeAdaptiveFormats(info, adaptiveInfo, isYouTubePreferLowBitrateEnabled(context.media))
                } catch (error) {
                  supplementaryFailed = true
                  if (finishCheckpoint) finishCheckpoint({ keep: false })
                  else if (!supplementaryInvalidated) controls?.reset?.()
                  if (this.disposed || context.signal?.aborted) throw Object.assign(new Error('yt-dlp 超时或已取消'), { code: 'cancelled' })
                  if (!hasPlayableHls && shouldSkipPlainFallback(error) && !isCookiesInvalidatedError(error)) throw error
                }
              }
              const recovered = await this.recoverHls(executable, args, info, proxyUrl, adaptive, context, providerFailed ? undefined : provider, controls, applyForceIpv4, useSystemCa)
              return bindResult(recovered, !providerFailed && !supplementaryFailed)
            } catch (error) {
              if (plugin) throw error
              context.emit({ stage: 'provider', status: 'failed', client: 'web', code: 'provider-prepare-failed', providerConfigured: true, providerOutcome: 'warning' })
              context.emit({ stage: 'adaptive', status: 'skipped', client: 'web', code: 'provider-prepare-failed', providerConfigured: true, providerOutcome: 'warning' })
            } finally { await plugin?.dispose().catch(() => {}) }
          }
          if (this.disposed || context.signal?.aborted) throw Object.assign(new Error('yt-dlp 超时或已取消'), { code: 'cancelled' })
          context.emit({ stage: 'adaptive', status: 'skipped', client: 'web', providerConfigured: false, providerOutcome: 'not-requested' })
          const primaryInfo = await this.runChild(executable, args, 'hls', proxyUrl, context, applyForceIpv4, useSystemCa)
          protectPrimaryAuthAfterSuccess()
          const recovered = await this.recoverHls(executable, args, primaryInfo, proxyUrl, adaptive, context, undefined, controls, applyForceIpv4, useSystemCa)
          return bindResult(recovered, false)
        } catch (error) {
          const failureCode = errorCode(error, 'extractor-failed')
          const isPrimaryAuthRefusal = !primarySucceeded
            && !(error instanceof StreamFailureError)
            && AUTH_REFUSAL_YOUTUBE_CODES.has(failureCode)
          // Only an explicit primary auth refusal may overwrite persisted LOGIN_INFO;
          // single-stream non-auth errors, transport/rate-limit failures, and post-success supplementary errors never strip auth.
          if (isPrimaryAuthRefusal) {
            controls?.setAllowAuthLoss?.(true)
          } else {
            controls?.setAllowAuthLoss?.(false)
            primaryCheckpoint?.({ keep: false })
          }
          if (cookiePath && controls) {
            const synced = controls.sync()
            if (isCookiesInvalidatedError(error)) {
              if (synced.stale) {
                throw Object.assign(new Error('YouTube 取流失败，请检查直播状态和网络'), {
                  code: 'extractor-failed',
                  ...(error && typeof error === 'object' && 'detail' in error ? { detail: (error as { detail?: unknown }).detail } : {}),
                })
              }
            } else if (!primarySucceeded && !synced.stale && synced.hadAuth && !synced.hasAuth && error instanceof Error
              && /^YouTube (?:bot check|sign in required|members only|age restricted)$/.test(error.message)) {
              throw Object.assign(new Error('YouTube cookies invalidated'), {
                code: 'cookies-invalidated',
                ...('detail' in error ? { detail: (error as { detail?: unknown }).detail } : {}),
              })
            }
          }
          throw error
        }
      }, runSignal)
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') {
        throw new Error('yt-dlp 超时或已取消')
      }
      throw error
    }
  }

  /** Retry Safari once only when live metadata has no currently usable playback path. */
  private async recoverHls(executable: string, args: string[], info: unknown, proxyUrl: string, adaptive: boolean, context: DiagnosticContext, provider?: YouTubePotProvider, controls?: YoutubeCookieControls, forceIpv4 = false, useSystemCa = false): Promise<unknown> {
    if (this.disposed || context.signal?.aborted) throw Object.assign(new Error('yt-dlp 超时或已取消'), { code: 'cancelled' })
    if (!isLiveMetadata(info) || youtubeFormats(info).length
      || youtubeSeparatedHlsFormats(info, 0).length
      || (adaptive && youtubeAdaptiveFormats(info, 0).length)) return info
    let plugin: PrivatePotPlugin | undefined
    const finishCheckpoint = controls?.checkpoint?.()
    let supplementaryInvalidated = false
    const supplementaryContext: DiagnosticContext = {
      ...context,
      onCookiesInvalidated: () => { supplementaryInvalidated = true },
      cookiesInvalidated: () => supplementaryInvalidated,
    }
    try {
      if (provider) {
        try {
          plugin = await prepareScriptOnlyPotPlugin(provider.pluginDir)
          context.emit({ stage: 'provider', status: 'prepared', client: 'web_safari', providerConfigured: true, providerOutcome: 'unconfirmed' })
        } catch { context.emit({ stage: 'provider', status: 'failed', client: 'web_safari', code: 'provider-prepare-failed', providerConfigured: true, providerOutcome: 'warning' }) }
      }
      if (this.disposed || context.signal?.aborted) throw Object.assign(new Error('yt-dlp 超时或已取消'), { code: 'cancelled' })
      const fallbackArgs = [
        ...(plugin && provider ? ['--plugin-dirs', plugin.pluginDir, '--extractor-args', `youtubepot-bgutilscript:server_home=${provider.serverHome}`] : []),
        '--extractor-args', 'youtube:player_client=web_safari']
      const recovered = await this.runChild(executable, [...args.slice(0, -2), ...fallbackArgs, ...args.slice(-2)], 'hls-fallback', proxyUrl, supplementaryContext, forceIpv4, useSystemCa)
      finishCheckpoint?.({ keep: !supplementaryInvalidated, allowAuthLoss: false })
      return mergeAdaptiveFormats(info, recovered, isYouTubePreferLowBitrateEnabled(context.media))
    } catch (error) {
      finishCheckpoint?.({ keep: false })
      if (this.disposed || context.signal?.aborted || isTlsCertificateFailure(error)) throw error
      // Retain the original live metadata so the resolver can classify its format limitation.
      return info
    } finally { await plugin?.dispose().catch(() => {}) }
  }

  private async runChild(executable: string, args: string[], stage: ChildStage, proxyUrl: string, context: DiagnosticContext, forceIpv4 = false, useSystemCa = false): Promise<unknown> {
    if (context.media) {
      const media = context.media
      const tls = mediaTlsPolicy(media, context.sourceUrl ?? '', Boolean(context.credentialed))
      if (credentialedHttpsProxy(proxyUrl)) tls.verifyProxyTls = true
      const filtered: string[] = []
      for (let index = 0; index < args.length; index++) {
        if (['--socket-timeout', '--retries', '--extractor-retries'].includes(args[index]!)) { index++; continue }
        filtered.push(args[index]!)
      }
      const socketTimeoutSeconds = media.requestTimeoutMs > 0 ? media.requestTimeoutMs / 1000 : 20
      const stepRetries = media.reconnectAttempts > 0 ? String(Math.min(media.reconnectAttempts, 5)) : '2'
      args = [
        ...(!tls.verifyTls && !tls.verifyProxyTls ? ['--no-check-certificates'] : []),
        '--socket-timeout', String(socketTimeoutSeconds),
        '--retries', stepRetries,
        '--extractor-retries', stepRetries, ...filtered,
      ]
    }
    const skipCertCheck = args.includes('--no-check-certificates')
    if (context.tlsVerified) {
      context.tlsVerified.active = !skipCertCheck
    }
    const applySystemCa = useSystemCa && !skipCertCheck
    if (applySystemCa) {
      args = ['--compat-options', 'no-certifi', ...args]
    }
    if (forceIpv4 && !proxyUrl && stage !== 'huya' && stage !== 'generic') {
      args = ['--force-ipv4', ...args]
    }
    const client = stage === 'adaptive'
      ? 'web'
      : stage === 'hls-fallback'
        ? 'web_safari'
        : stage === 'huya'
          ? 'huya'
          : stage === 'generic'
            ? 'generic'
            : 'default'
    const providerConfigured = args.includes('--plugin-dirs')
    const event = (value: Omit<YtDlpDiagnostic, 'stage' | 'client' | 'extractionId'>) => context.emit({ ...value, stage, client, providerConfigured })
    let caBundleLease: CaBundleLease | undefined
    if (applySystemCa && this.options.systemCa?.acquireCaBundle) {
      let abortedWait = false
      const pendingLease = Promise.resolve(this.options.systemCa.acquireCaBundle(context.signal)).then(
        lease => {
          if (abortedWait || this.disposed || context.signal?.aborted) {
            lease?.release()
            return undefined
          }
          return lease
        },
        () => undefined,
      )
      try {
        caBundleLease = await raceAbort(pendingLease, context.signal)
      } catch {
        abortedWait = true
      }
    }
    if (this.disposed || context.signal?.aborted) {
      caBundleLease?.release()
      event({ status: 'cancelled', code: 'cancelled', stopReason: 'cancelled', stopped: true })
      throw Object.assign(new Error('yt-dlp 超时或已取消'), { code: 'cancelled' })
    }
    event({ status: 'started', providerOutcome: providerConfigured ? 'unconfirmed' : 'not-requested' })
    // Only this child (and its JS runtime) inherits Electron's Node mode.
    const env: NodeJS.ProcessEnv = { ...cleanProxyEnvironment(this.options.env ?? process.env), ELECTRON_RUN_AS_NODE: '1', NODE_USE_SYSTEM_CA: '1', PYTHONIOENCODING: 'utf-8',
      ...(caBundleLease ? { SSL_CERT_FILE: caBundleLease.path } : {}),
      ...(this.options.toolContext?.providerCacheHome ? { XDG_CACHE_HOME: this.options.toolContext.providerCacheHome } : {}) }
    // EJS rejects any runtime stderr, including Node's FORCE_COLOR/NO_COLOR conflict warning.
    delete env.FORCE_COLOR
    // The script provider forwards yt-dlp's proxy; its empty-proxy environment fallback is also cleared.
    if (proxyUrl) { env.HTTP_PROXY = proxyUrl; env.HTTPS_PROXY = proxyUrl; env.ALL_PROXY = proxyUrl }
    const runtime = this.options.networkRuntimePath
    if (!path.isAbsolute(runtime) || /["\r\n\0]/.test(runtime)) {
      caBundleLease?.release()
      event({ status: 'failed', code: 'runtime-unavailable' })
      throw Object.assign(new Error('取流网络运行时不可用'), { code: 'runtime-unavailable' })
    }
    // Strip inherited host NODE_OPTIONS (e.g. --trace-warnings / --inspect) so EJS never
    // receives unexpected stderr noise. Forward slashes keep Windows paths intact with spaces.
    env.NODE_OPTIONS = `--require="${runtime.replace(/\\/g, '/')}"`
    try {
      if (!proxyUrlHasCredentials(proxyUrl)) {
        return await this.spawnChild(executable, ['--proxy', proxyUrl, ...args], stage, proxyUrl, context, env, event, providerConfigured)
      }
      // Keep credentialed proxy URLs off process argv and disk by piping a one-shot config on stdin.
      const quoted = `'${proxyUrl.replaceAll("'", `'"'"'`)}'`
      const argsWithoutIgnoreConfig = args.filter(arg => arg !== '--ignore-config')
      return await this.spawnChild(
        executable,
        ['--ignore-config', '--config-locations', '-', ...argsWithoutIgnoreConfig],
        stage,
        proxyUrl,
        context,
        env,
        event,
        providerConfigured,
        `--proxy ${quoted}\n`,
      )
    } finally {
      caBundleLease?.release()
    }
  }

  private spawnChild(
    executable: string,
    childArgs: string[],
    stage: ChildStage,
    proxyUrl: string,
    context: DiagnosticContext,
    env: NodeJS.ProcessEnv,
    event: (value: Omit<YtDlpDiagnostic, 'stage' | 'client' | 'extractionId'>) => void,
    providerConfigured: boolean,
    stdinConfig?: string,
  ): Promise<unknown> {
    return new Promise((resolve, reject) => {
      let stdout = ''
      let stdoutBytes = 0
      let stderr = ''
      let stopReason: YtDlpDiagnostic['stopReason']
      let settled = false
      let exitCode: number | null = null
      let exitGraceTimer: ReturnType<typeof setTimeout> | undefined
      let child: ChildProcess
      try {
        child = (this.options.spawn ?? spawn)(executable, childArgs, {
          env, shell: false, windowsHide: true, detached: process.platform !== 'win32',
          stdio: [stdinConfig !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        })
      } catch (error) {
        event({ status: 'failed', code: 'spawn-failed' })
        reject(Object.assign(new Error('无法启动 yt-dlp，请检查工具路径'), { code: 'spawn-failed', detail: diagnosticDetails(error) }))
        return
      }
      if (stdinConfig !== undefined) {
        // Attach a no-op error guard immediately so delayed EMFILE/ENFILE errors on child
        // can never surface as an uncaught exception if failStdin settles early.
        child.on('error', () => {})
      }
      this.children.add(child)
      const finish = () => {
        clearTimeout(timer)
        clearTimeout(exitGraceTimer)
        context.signal?.removeEventListener('abort', abort)
        this.children.delete(child)
        this.activeStops.delete(child)
      }
      const failStdin = (error?: unknown) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        clearTimeout(exitGraceTimer)
        context.signal?.removeEventListener('abort', abort)
        this.activeStops.delete(child)
        destroyChildStdio(child)
        void this.terminate(child).finally(() => {
          this.children.delete(child)
        })
        event({ status: 'failed', code: 'spawn-failed' })
        reject(Object.assign(new Error('无法向 yt-dlp 传递代理配置'), {
          code: 'spawn-failed',
          ...(error === undefined ? {} : { detail: diagnosticDetails(error) }),
        }))
      }
      const complete = (code: number | null) => {
        if (settled) return
        settled = true
        finish()
        const warnings = warningCodes(stderr)
        const completed = { exitCode: Number.isSafeInteger(code) ? code : null, warnings,
          providerOutcome: warnings.includes('token-provider') ? 'warning' as const : providerConfigured ? 'unconfirmed' as const : 'not-requested' as const }
        if (stopReason === 'output-limit') {
          event({ ...completed, status: 'failed', code: 'output-limit', stopped: true, stopReason })
          reject(Object.assign(new Error('yt-dlp 媒体信息超过大小限制'), { code: 'output-limit' })); return
        }
        if (stopReason || this.disposed) {
          const reason = stopReason ?? 'cancelled'
          event({ ...completed, status: reason === 'cancelled' ? 'cancelled' : 'failed', code: reason, stopped: true, stopReason: reason })
          reject(Object.assign(new Error('yt-dlp 超时或已取消'), { code: reason })); return
        }
        if (code !== 0) {
          const fatal = fatalStderr(stderr)
          if (proxyUrl && ytDlpProxyConnectionFailure(fatal)) {
            event({ ...completed, status: 'failed', code: 'proxy-unreachable', stopped: false })
            reject(ytDlpProxyConnectionError({ exitCode: code, stderr })); return
          }
          const classified = classifyFfmpegStderr(fatal)
          const isYouTubeStage = stage !== 'huya' && stage !== 'generic'
          const ytCode = isYouTubeStage ? youtubeFailureCode(fatal) : 'extractor-failed'
          if (classified?.stage === 'proxy') {
            const failure = proxyUrl ? classifyNetworkFailure(new Error(fatal), 'proxy') : classified
            event({ ...completed, status: 'failed', code: fixedCode(failure.code, 'extractor-failed'), stopped: false })
            reject(new StreamFailureError(failure)); return
          }
          // Single-stream non-auth failures (offline, geo-restricted, private) take precedence over cookie rotation
          // warnings so an unrelated stream error never strips persisted YouTube LOGIN_INFO credentials.
          if (isYouTubeStage && NON_AUTH_YOUTUBE_CODES.has(ytCode)) {
            event({ ...completed, status: 'failed', code: ytCode, stopped: false })
            reject(Object.assign(new Error(youtubeFailureLabel(fatal)), { code: ytCode, detail: diagnosticDetails({ exitCode: code, stderr }) }))
            return
          }
          // Non-auth transport, rate-limit (429), and upstream 5xx failures take precedence over
          // non-fatal cookie rotation warnings when YouTube did not return a specific auth refusal.
          if (isYouTubeStage && ytCode === 'extractor-failed' && classified
            && (classified.stage === 'connect' || classified.code === 'http-429' || /^http-5\d{2}$/.test(classified.code))) {
            const failure = proxyUrl ? classifyNetworkFailure(new Error(fatal), 'proxy') : classified
            event({ ...completed, status: 'failed', code: fixedCode(failure.code, 'extractor-failed'), stopped: false })
            reject(new StreamFailureError(failure))
            return
          }
          // Only treat a cookie-invalidation warning as credential loss when corroborated by an auth refusal,
          // HTTP 401/403, or an explicit fatal invalidation error; generic extractor errors (e.g. unavailable
          // formats) must never strip an otherwise valid persisted LOGIN_INFO.
          const authFailureCorroborated = AUTH_REFUSAL_YOUTUBE_CODES.has(ytCode)
            || classified?.code === 'http-401'
            || classified?.code === 'http-403'
            || youtubeCookiesInvalidated(fatal)
          if (isYouTubeStage && context.credentialed && authFailureCorroborated && (youtubeCookiesInvalidated(stderr) || context.cookiesInvalidated?.())) {
            context.onCookiesInvalidated?.(true)
            event({ ...completed, status: 'failed', code: 'cookies-invalidated', stopped: false })
            reject(Object.assign(new Error('YouTube cookies invalidated'), {
              code: 'cookies-invalidated',
              detail: diagnosticDetails({ exitCode: code, stderr }),
            }))
            return
          }
          // An explicit YouTube refusal (such as bot-check) takes precedence over earlier
          // non-fatal webpage warnings like HTTP 429 so the UI can offer sign-in or node switching.
          if (isYouTubeStage && ytCode !== 'extractor-failed') {
            event({ ...completed, status: 'failed', code: ytCode, stopped: false })
            reject(Object.assign(new Error(youtubeFailureLabel(fatal)), { code: ytCode, detail: diagnosticDetails({ exitCode: code, stderr }) }))
            return
          }
          if (classified) {
            const failure = proxyUrl ? classifyNetworkFailure(new Error(fatal), 'proxy') : classified
            event({ ...completed, status: 'failed', code: fixedCode(failure.code, 'extractor-failed'), stopped: false })
            reject(new StreamFailureError(failure)); return
          }
          event({ ...completed, status: 'failed', code: ytCode, stopped: false })
          if (stage === 'huya') {
            reject(Object.assign(new Error(/sign in|login|required|forbidden|restricted|geo.restrict|登录|封禁|整改/i.test(fatal)
              ? '虎牙访问受限，当前暂不支持登录' : /not (?:currently )?live|offline|未开播/i.test(fatal)
                ? '虎牙房间当前未开播' : '虎牙取流失败，请检查直播状态和网络'), { detail: diagnosticDetails({ exitCode: code, stderr }) }))
            return
          }
          if (stage === 'generic') {
            const genericErr = /unsupported url/i.test(fatal)
              ? { code: 'unsupported-url', message: '该网址暂不支持通用匿名取流，未找到可播放媒体' }
              : /not (?:currently )?live|offline|is offline|will begin|has ended|未开播/i.test(fatal)
                ? { code: 'not-live', message: '目标频道当前未开播或直播已结束' }
                : /geo.?restrict|not available in your country|location/i.test(fatal)
                  ? { code: 'geo-restricted', message: '目标内容受地区限制，无法匿名访问' }
                  : /sign.?in|log.?in|authentication required|not a bot|cookies|members.?only|age.?restrict|private video|subscriber.?only|403|forbidden/i.test(fatal)
                    ? { code: 'sign-in', message: '目标网站需要登录或触发风控，匿名通用模式暂不支持' }
                    : { code: 'extractor-failed', message: '通用匿名取流失败，请检查链接状态与网络环境' }
            reject(Object.assign(new Error(genericErr.message), {
              code: genericErr.code,
              detail: diagnosticDetails({ exitCode: code, stderr }),
            }))
            return
          }
          reject(Object.assign(new Error(youtubeFailureLabel(fatal)), { code: 'extractor-failed', detail: diagnosticDetails({ exitCode: code, stderr }) }))
          return
        }
        if (stage !== 'huya' && stage !== 'generic' && context.credentialed && youtubeCookiesInvalidated(stderr)) {
          context.onCookiesInvalidated?.(false)
        }
        try {
          const result: unknown = JSON.parse(stdout)
          const hasValidFormats = result !== null && typeof result === 'object' && 'formats' in result
            && (Array.isArray(result.formats) || (stage === 'generic' && (result.formats === null || result.formats === undefined)))
          if (!result || typeof result !== 'object' || !('metadata' in result) || !result.metadata
            || typeof result.metadata !== 'object' || Array.isArray(result.metadata)
            || !hasValidFormats) throw new Error('invalid metadata envelope')
          const formats = Array.isArray((result as { formats?: unknown }).formats) ? (result as { formats: unknown[] }).formats : []
          const info = { ...result.metadata, formats }
          const nonYouTube = stage === 'huya' || stage === 'generic'
          const adaptiveFormats = nonYouTube ? [] : youtubeAdaptiveFormats(info, 0)
          event({ ...completed, status: 'resolved', stopped: false,
            heights: heights(formats.map(format => (format && typeof format === 'object' && 'height' in format ? (format as { height?: unknown }).height : undefined))),
            adaptiveHeights: heights(adaptiveFormats.map(format => format.height)),
            formats: formatSummary(info, nonYouTube),
            providerOutcome: observedToken(formats) ? 'token-observed' : completed.providerOutcome })
          resolve(info)
        } catch (error) {
          event({ ...completed, status: 'failed', code: 'invalid-metadata', stopped: false })
          reject(Object.assign(new Error('yt-dlp 返回无效的媒体信息'), { code: 'invalid-metadata', detail: diagnosticDetails(error) }))
        }
      }
      const stop = (reason: NonNullable<YtDlpDiagnostic['stopReason']>) => {
        if (stopReason) return
        stopReason = reason
        stdout = ''
        void this.terminate(child).finally(() => {
          // If an orphaned grandchild inherited stdio handles on Windows, 'close' may never arrive
          // after termination. Destroy parent pipe ends and settle so runChild/dispose cannot hang.
          if (settled) return
          destroyChildStdio(child)
          complete(exitCode)
        })
      }
      this.activeStops.set(child, () => stop('cancelled'))
      const configuredTimeoutMs = context.media?.startupTimeoutMs ?? 120_000
      const timeoutMs = this.options.timeoutMs ?? configuredTimeoutMs
      const timer = timeoutMs > 0 ? setTimeout(() => stop('timeout'), timeoutMs) : undefined
      const abort = () => stop('cancelled')
      context.signal?.addEventListener('abort', abort, { once: true })
      if (context.signal?.aborted) abort()
      child.stdout?.on('data', (chunk: Buffer) => {
        if (stopReason || this.disposed) return
        stdoutBytes += chunk.length
        if (stdoutBytes > MAX_METADATA_BYTES) { stop('output-limit'); return }
        stdout += chunk.toString('utf8')
      })
      child.stderr?.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString('utf8')).slice(-32_768) })
      child.once('error', error => {
        if (settled) return
        settled = true
        finish()
        event({ status: 'failed', code: 'spawn-failed' })
        reject(Object.assign(new Error('无法启动 yt-dlp，请检查工具路径'), { code: 'spawn-failed', detail: diagnosticDetails(error) }))
      })
      child.once('exit', (code) => {
        if (settled) return
        exitCode = code
        // Bound waiting for 'close' after yt-dlp itself has already exited, in case a grandchild held pipe handles open.
        if (!exitGraceTimer) {
          exitGraceTimer = setTimeout(() => {
            if (settled) return
            destroyChildStdio(child)
            complete(exitCode)
          }, stopReason ? 200 : 1_500)
          exitGraceTimer.unref?.()
        }
      })
      child.once('close', (code) => complete(code))
      if (stdinConfig !== undefined && !settled && !stopReason) {
        if (!child.stdin) {
          failStdin()
          return
        }
        child.stdin.on('error', (error: NodeJS.ErrnoException) => {
          const code = error?.code
          if (code === 'EPIPE' || code === 'ERR_STREAM_DESTROYED') return
          failStdin(error)
        })
        try {
          child.stdin.end(stdinConfig, 'utf8')
        } catch (error) {
          failStdin(error)
        }
      }
    })
  }

  private terminate(child: ChildProcess): Promise<void> {
    let pending = this.terminations.get(child)
    if (!pending) {
      // stdout, timeout and disposal can race while the native child is still closing.
      pending = Promise.resolve().then(() => (this.options.killTree ?? killProcessTree)(child))
        .catch(() => { try { child.kill() } catch { /* Already closed. */ } })
      this.terminations.set(child, pending)
    }
    return pending
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.disposeController.abort()
    for (const stopChild of [...this.activeStops.values()]) stopChild()
    await Promise.allSettled([...this.children].map((child) => this.terminate(child)))
    await Promise.allSettled([...this.pending])
    await this.options.systemCa?.dispose?.().catch(() => {})
  }
}

/**
 * Recover HLS and adaptive tracks for the same broadcast while retaining explicit format IDs.
 */
export function mergeAdaptiveFormats(hlsInfo: unknown, adaptiveInfo: unknown, preferLowBitrate = false): unknown {
  const hls = hlsInfo && typeof hlsInfo === 'object' ? hlsInfo as Record<string, unknown> : null
  const adaptive = adaptiveInfo && typeof adaptiveInfo === 'object' ? adaptiveInfo as Record<string, unknown> : null
  if (!hls || !adaptive || !Array.isArray(hls.formats) || !Array.isArray(adaptive.formats)) return hlsInfo
  // A channel can change broadcasts between independent extractions. Never pair
  // one live video's HLS fallback with another video's adaptive elementary streams.
  if (typeof hls.id !== 'string' || adaptive.id !== hls.id || adaptive.is_live !== true
    || (typeof adaptive.live_status === 'string' && adaptive.live_status !== 'is_live')) return hlsInfo
  let baseFormats = hls.formats as Record<string, unknown>[]
  let best = youtubeFormats(hlsInfo)[0]
  if (!best) {
    const recovered = youtubeFormats(adaptiveInfo)
    const recoveredIds = new Set(recovered.map(format => format.format_id))
    // Replace unusable entries with the same id rather than hiding the recovered rendition.
    if (recovered.length) baseFormats = [
      ...baseFormats.filter(format => !recoveredIds.has(String(format?.format_id))),
      ...(adaptive.formats as Record<string, unknown>[]).filter(format => recoveredIds.has(String(format?.format_id))),
    ]
    best = recovered[0]
  }
  const recoveredSeparated = youtubeSeparatedHlsFormats(adaptiveInfo, 0, preferLowBitrate, true)
  const bestSeparatedHeight = best
    ? 0
    : Math.max(
        youtubeSeparatedHlsFormats({ ...hls, formats: baseFormats }, 0)[0]?.height ?? 0,
        recoveredSeparated[0]?.height ?? 0,
      )
  const accepted = youtubeAdaptiveFormats(
    adaptiveInfo,
    preferLowBitrate ? 0 : Math.max(best?.height ?? 0, bestSeparatedHeight),
    preferLowBitrate,
    true,
  )
  const renditions = [...recoveredSeparated, ...accepted]
  if (!renditions.length) return baseFormats === hls.formats ? hlsInfo : { ...hls, formats: baseFormats }
  const videoIds = new Set(renditions.map(format => format.format_id))
  const audioUrls = new Set(renditions.map(format => format.audioUrl ?? format.adaptive?.audioUrl).filter(Boolean))
  const extra = (adaptive.formats as Record<string, unknown>[]).filter(format =>
    videoIds.has(String(format?.format_id)) || (typeof format?.url === 'string' && audioUrls.has(format.url)))
  const extraIds = new Set(extra.map(format => String(format.format_id)))
  return { ...hls, formats: [...baseFormats.filter(format => !extraIds.has(String(format.format_id))), ...extra] }
}

async function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) {
    void promise.catch(() => {})
    throw Object.assign(new Error('yt-dlp 超时或已取消'), { code: 'cancelled' })
  }
  return await new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      void promise.catch(() => {})
      reject(Object.assign(new Error('yt-dlp 超时或已取消'), { code: 'cancelled' }))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value) },
      error => { signal.removeEventListener('abort', onAbort); reject(error) },
    )
  })
}
