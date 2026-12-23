import { createHash, randomUUID } from 'node:crypto'
import { createDouyuRoomResolver, type ResolveDouyuRoom } from '../server/platforms/douyuRoom'
import type { AcquisitionService } from '../server/api'
import { createBilibiliAnchorNameFetcher, createResolverDeps, sanitizedFailure } from '../server/api'
import { mediaRequestPolicy, type ProxyConfig } from '../server/config'
import { mediaChild, mediaEntry, type MediaAccess } from '../server/mediaAccess'
import { probeMediaKind } from '../server/mediaProbe'
import { inspectDirectHlsStream } from '../server/platforms/directHls'
import { detectPlatform, resolveStream, type PlatformKind, type QualityOption, type ResolveResult, type ResolvedStream } from '../server/platforms'
import type { ResolveFailure, VideoCodec, YouTubeLowBitrateCodec } from '../server/platforms/types'
import { isYouTubeRefusal, YOUTUBE_REFUSALS, youtubeAdaptiveFormats, youtubeFormats, youtubeSeparatedHlsFormats } from '../server/platforms/youtube'
import { isHuyaRestrictedQuality, normalizeHuyaEndpoint, orderHuyaFallbackQualities } from '../server/platforms/huya'
import { hasExplicitDirectHeaders, type DirectStreamOptions } from '../src/core/directStream'
import { extractFallbackHttpUrl } from '../src/core/mediaSources'
import { isRtmpScheme, parseRtmpUrl } from '../src/core/rtmpUrl'
import { isValidBufferRetentionSeconds } from '../src/core/types'
import { checkUrlSyntax, ProxyError, type Resolver } from '../server/safeFetch'
import { activePlatformProxyUrl, isYouTubePreferLowBitrateEnabled } from '../server/mediaNetworkOptions'
import { directNetwork, networkContext, parseCustomProxyRoute, withDirectRouteIpv4, withNetworkDirectIpv4, withoutDirectRouteIpv4, withoutNetworkDirectIpv4, type NetworkContext } from '../server/networkPolicy'
import { StreamFailureError, classifyNetworkFailure, sanitizeRefusalDetail, streamFailureForCode, type StreamFailure } from '../server/networkFailure'
import { isExtraStreamId, isStreamId, type StreamId } from './streamIdentity'
import { isPostPublishQualityFallbackFailure, type BufferInput, type BufferLastRunInfo, type BufferManager, type BufferResolveOptions, type BufferStartOptions, type BufferState, type BufferStreamMetadata, type StagedBuffer } from './bufferManager'
import { createRtmpRedirectState, type RtmpRedirectState } from './rtmpClient'
import type { LoginManager } from './login'
import { getYouTubeExtractionBinding, youtubeSingleRouteDigest, type YtDlpDiagnostic } from './ytdlp'
import { getPluginStreamExtractionHandle, pluginRequiredFailure, type PlatformHostRouter } from './plugins/platformHost'
import type { AcquisitionDiagnosticRecorder, DiagnosticAttemptSink } from './diagnosticContracts'
import { diagnosticCode } from './diagnosticSanitizer'

type Selection = {
  input: string
  platform?: PlatformKind
  quality?: string
  preferAdaptive?: boolean
  preferHighestQuality?: boolean
  compactStream?: boolean
  retainSeconds?: number
  excludeVideoCodecs?: readonly YouTubeLowBitrateCodec[]
  direct?: DirectStreamOptions
  stream: ResolvedStream
  readBytes?: () => number
  mediaRevision?: number
  mediaRelease?: () => void
}

type ActiveSlot = {
  generation: number
  bufferGeneration: number
  bufferRouteGeneration?: string
  selection: Selection
  publicStream: ResolvedStream
  request?: AbortController
  healthy: boolean
  lastDeterministicRefusal?: StreamFailure
}

type PendingAttempt = {
  generation: number
  selection?: Selection
  request?: AbortController
  cancelWait?: () => void
  discard?: () => Promise<void>
}

type UncommittedDirectOwner = {
  generation: number
  routeGeneration?: string
}

type FallbackBudget = { remaining: number }

type ResolveOptions = {
  preserveActive?: boolean
  preserveOnNoopSwitch?: boolean
  reuseYoutubeCache?: boolean
  authRetried?: boolean
  allowHuyaAuthFallback?: boolean
  excludedHuyaQualities?: Set<string>
  huyaFallbackBudget?: FallbackBudget
  deniedHuyaLabel?: string
  deniedHuyaReason?: 'auth' | 'unavailable'
  allowBilibiliCodecFallback?: boolean
  disableDolby?: boolean
  excludeFormats?: Set<'fmp4' | 'ts' | 'flv'>
  excludeVideoCodecs?: readonly YouTubeLowBitrateCodec[]
  preferHighestQuality?: boolean
  compactStream?: boolean
  retainSeconds?: number
}

type YouTubeAuthProof = {
  authGeneration: number
  authKey: string | null
  authSignal?: AbortSignal
}

class AuthChangedError extends Error {
  constructor() {
    super('YouTube 账号状态已变更')
    this.name = 'AuthChangedError'
  }
}

type CachedYouTubeMetadata = {
  channel: string
  info: unknown
  expiresAt: number
  mediaConfigKey: string
  fixedRoute: boolean
  extractionUrl?: string
  extractionRouteKey: string
  candidateRouteKeys: ReadonlyMap<string, string>
  streamUrls: readonly string[]
  authGeneration: number
  authKey: string
  authSignal?: AbortSignal
  adaptiveExtracted: boolean
  ipv4Preferred?: boolean
  ipv4Strict?: boolean
}
const YOUTUBE_SWITCH_CACHE_TTL_MS = 10 * 60_000
const YOUTUBE_URL_EXPIRE_MARGIN_MS = 10 * 60_000
const MAX_YOUTUBE_ROUTE_SNAPSHOT_URLS = 48
const AUTH_VERIFY_TIMEOUT_MS = 10_000
const CACHE_WRITE_TIMEOUT_MS = 5_000
const ZERO_TIMEOUT_NO_PROGRESS_MS = 60_000
const ZERO_TIMEOUT_ADAPTIVE_NO_PROGRESS_MS = 120_000
const MAX_UNSEALED_RUN_FAILURES_FOR_PACKET_RENEWAL = 2
const DETERMINISTIC_REFUSAL_CODES = new Set([
  'cookies-invalidated',
  'bot-check',
  'sign-in',
  'members-only',
  'age-restricted',
  'geo-restricted',
  'private',
  'room-banned',
  'not-live',
  'room-not-found',
  'login-required',
])

const MAX_HUYA_AUTH_FALLBACKS = 5
const MAX_HUYA_PRE_SEGMENT_CDNS = 3
const MAX_BILIBILI_CODEC_FALLBACKS = 4
const BILIBILI_POST_PUBLISH_FORMAT_FALLBACK_FAILURES = 2
const MAX_BILIBILI_POST_PUBLISH_FORMAT_PROBES = 2
/** Compact DVR retention window (seconds) for extra split-screen streams in extreme performance mode. */
const COMPACT_EXTRA_RETAIN_SECONDS = 45

/** Only main-produced, checked inputs can reach the buffer's ffmpeg spawner. */
export class Acquisition implements AcquisitionService {
  private readonly activeSlots = new Map<StreamId, ActiveSlot>()
  private readonly youtubeCache = new Map<StreamId, CachedYouTubeMetadata>()
  private readonly latestGenerations = new Map<StreamId, number>()
  private readonly pendingAttempts = new Map<StreamId, PendingAttempt>()
  private readonly uncommittedDirectOwners = new Map<StreamId, UncommittedDirectOwner>()
  private readonly directBufferStartedGeneration = new Map<StreamId, number>()
  private readonly subscribers = new Set<(state: BufferState) => void>()
  private readonly youtubeAuthListeners = new Set<() => void>()
  private readonly lastBufferStates = new Map<StreamId, BufferState>()
  private readonly lastEmittedStates = new Map<StreamId, string>()
  private readonly douyuIdentityCache = new Map<string, { displayRoom?: string; streamerName?: string }>()
  private readonly fetchBilibiliAnchor: (uid: string, network?: NetworkContext) => Promise<string | null>
  private bufferUnsubscribe?: () => void
  private generationSequence = 0
  private bufferGenerationSequence = 0
  private youtubeAuthGeneration = 0
  private disposed = false

  constructor(private readonly deps: {
    buffer: Pick<BufferManager, 'stop' | 'subscribe'> & {
      start: (role: StreamId, resolve: (hlsOnly?: boolean, options?: BufferResolveOptions) => Promise<BufferInput>, options?: BufferStartOptions) => Promise<{ url: string; generation?: string }>
      stage?: BufferManager['stage']
      stopGeneration?: BufferManager['stopGeneration']
      stateOf?: BufferManager['stateOf']
    }
    logins: Pick<LoginManager, 'login' | 'loginStatus' | 'logout' | 'cookieHeader'> & {
      twitchAuthorization?: (requestUrl?: string) => Promise<string>
      youtubeAuthRevision?: () => number | string | Promise<number | string>
    }
    runYtDlp: (url: string, adaptive?: boolean, network?: NetworkContext, diagnostic?: (event: YtDlpDiagnostic) => void) => Promise<unknown>
    diagnostics?: AcquisitionDiagnosticRecorder
    proxy: ProxyConfig
    network?: (platform: PlatformKind | null) => NetworkContext
    mediaInput?: (url: string, headers: Record<string, string> | undefined, network: NetworkContext, access?: MediaAccess) => Promise<{ url: string; proxyUrl: string; readFailure?: () => StreamFailure | undefined; readBytes?: () => number; readCommercialBreak?: () => boolean; release?: () => void }>
    fetchImpl?: typeof fetch
    resolveDouyuRoom?: ResolveDouyuRoom
    dns?: Resolver
    readyTimeoutMs?: number
    preferHardwareCodecs?: () => boolean
    ensureTools?: (platform: PlatformKind | null) => Promise<void>
    platformHost?: PlatformHostRouter
    builtinPlatformsEnabled?: boolean
  }) {
    this.fetchBilibiliAnchor = createBilibiliAnchorNameFetcher(deps.proxy, deps.fetchImpl)
  }

  private detectInputPlatform(input: string, explicit?: PlatformKind): PlatformKind | null {
    return this.deps.platformHost
      ? this.deps.platformHost.detectPlatform(input, explicit)
      : detectPlatform(input, explicit)
  }

  async resolve(
    input: string,
    platform: PlatformKind | undefined,
    role: StreamId,
    quality?: string,
    preferAdaptive = false,
    direct?: DirectStreamOptions,
    confirmedRoom?: string,
    excludeVideoCodecs?: readonly YouTubeLowBitrateCodec[],
    preferHighestQuality?: boolean,
    compactStream?: boolean,
    retainSeconds?: number,
  ): Promise<ResolveResult> {
    const effectiveCompact = compactStream && isExtraStreamId(role) ? true : undefined
    const validRetainSeconds = retainSeconds !== undefined && isValidBufferRetentionSeconds(retainSeconds)
      ? retainSeconds
      : undefined
    const diagnostic = this.detectInputPlatform(input, platform) === 'youtube' ? this.deps.diagnostics?.begin(role) : undefined
    try {
      const result = stripInternalFailure(await this.resolveAttempt(
        input,
        platform,
        role,
        quality,
        preferAdaptive,
        direct,
        confirmedRoom,
        diagnostic,
        {
          ...(excludeVideoCodecs?.length ? { excludeVideoCodecs } : {}),
          ...(preferHighestQuality !== undefined ? { preferHighestQuality } : {}),
          ...(effectiveCompact ? { compactStream: true } : {}),
          ...(validRetainSeconds !== undefined ? { retainSeconds: validRetainSeconds } : {}),
        },
      ))
      diagnostic?.finish(result.ok ? 'resolved' : 'failed', result.ok
        ? { stage: 'buffer', status: 'resolved' }
        : { stage: 'resolve', status: 'failed', code: diagnosticCode(result.failure.reason ?? result.failure.code) })
      return result
    } catch (error) {
      diagnostic?.finish('failed', { stage: 'resolve', status: 'failed', code: errorDiagnosticCode(error) })
      throw error
    }
  }

  private async resolveAttempt(
    input: string,
    platform: PlatformKind | undefined,
    role: StreamId,
    quality?: string,
    preferAdaptive = false,
    direct?: DirectStreamOptions,
    confirmedRoom?: string,
    diagnostic?: DiagnosticAttemptSink,
    options: ResolveOptions = {},
  ): Promise<ResolveResult> {
    const cancelled = () => {
      diagnostic?.finish('cancelled', { stage: 'resolve', status: 'cancelled', code: 'cancelled' })
      return refusal('片源操作已被替换')
    }
    if (!isStreamId(role)) return refusal('播放会话无效')
    const generation = ++this.generationSequence
    this.latestGenerations.set(role, generation)
    const previousPending = this.pendingAttempts.get(role)
    if (previousPending) this.cancelPending(role, previousPending)

    const preserveActive = Boolean(options.preserveActive && this.activeSlots.has(role))
    // Keep any currently playing active stream and its media gateway signal intact until the
    // candidate source actually takes over the buffer (never abort healthy A when B fails page resolve).
    if (this.disposed) return refusal('取流服务已关闭')

    // Local fixtures bypass acquisition but still release the previous producer.
    if (/^\/test-sources\/(?:[\w-]+\/)*[\w-]+\.(?:m3u8|mp4|webm|mov|mkv|ts)$/.test(input)
      && (platform === undefined || platform === 'direct')) {
      const previousActive = this.activeSlots.get(role)
      this.releaseActiveSlot(role)
      this.youtubeCache.delete(role)
      this.uncommittedDirectOwners.delete(role)
      await this.stopOwnedBuffer(role, generation, previousActive?.bufferRouteGeneration, true)
      if (generation !== this.latestGenerations.get(role) || this.disposed) return cancelled()
      const bufferGeneration = ++this.bufferGenerationSequence
      const stream: ResolvedStream = {
        platform: 'direct', channel: 'fixture', kind: input.endsWith('.m3u8') ? 'hls' : 'progressive',
        url: input, label: direct?.label ?? '本地测试源', requiresProxy: false, bufferGeneration, producerId: generation,
      }
      this.activeSlots.set(role, {
        generation,
        bufferGeneration,
        selection: {
          input,
          platform,
          quality,
          preferAdaptive,
          ...(options.preferHighestQuality !== undefined ? { preferHighestQuality: options.preferHighestQuality } : {}),
          ...(options.compactStream !== undefined ? { compactStream: options.compactStream } : {}),
          ...(direct ? { direct } : {}),
          stream,
        },
        publicStream: stream,
        healthy: true,
      })
      return { ok: true, stream: structuredClone(stream) }
    }
    if (!this.deps.proxy.enabled) return refusal('远程媒体读取已关闭')
    if (this.deps.platformHost?.whenCatalogPrepared) {
      const catalogWait = new AbortController()
      const catalogPending: PendingAttempt = {
        generation,
        selection: this.activeSlots.get(role)?.selection,
        cancelWait: () => catalogWait.abort(),
      }
      this.pendingAttempts.set(role, catalogPending)
      const prep = await this.deps.platformHost.whenCatalogPrepared(catalogWait.signal)
      if (this.pendingAttempts.get(role) === catalogPending) {
        this.pendingAttempts.delete(role)
      }
      if (generation !== this.latestGenerations.get(role) || this.disposed) return cancelled()
      if (!prep.ok) {
        return {
          ok: false,
          failure: {
            code: 'upstream-error',
            stage: 'resolve',
            reason: prep.reason === 'aborted' ? 'cancelled' : 'catalog-unavailable',
            message: prep.message,
          },
        }
      }
    }
    const detected = this.detectInputPlatform(input, platform)
    if (detected !== 'youtube') this.youtubeCache.delete(role)
    const previousSlot = this.activeSlots.get(role)
    const sameSource = previousSlot?.selection.input === input && previousSlot.selection.platform === platform
      ? previousSlot.selection.stream : undefined
    const requestedAdaptive = sameSource?.qualities?.find(option => option.id === quality && option.adaptive)
    const requestedNonAdaptiveOption = Boolean(
      quality && sameSource?.qualities?.some(option => option.id === quality && !option.adaptive),
    )
    const routeNetwork = this.deps.network?.(detected) ?? networkContext(detected)
    const preferHardwareCodecs = this.deps.preferHardwareCodecs?.() ?? true
    const excludedCodecs = new Set<YouTubeLowBitrateCodec>(options.excludeVideoCodecs ?? [])
    const effectiveLowBitrate = isYouTubePreferLowBitrateEnabled(routeNetwork.media)
      && !(excludedCodecs.has('av1') && excludedCodecs.has('vp9'))
    const cacheExtra = { preferHardwareCodecs, excludeVideoCodecs: options.excludeVideoCodecs }
    // Skip PO provider and supplementary web extraction on initial <=1080p HLS-capped requests
    // (unless low-bitrate codec preference needs adaptive AV1/VP9 candidates) or when explicitly
    // switching to a known non-adaptive HLS tier; higher/adaptive tiers extract on demand.
    const fastHlsOnlyProbe = detected === 'youtube' && !preferAdaptive && !requestedAdaptive && (
      (!effectiveLowBitrate && isYouTubeHlsCappedQuality(quality))
      || requestedNonAdaptiveOption
    )
    const needsAdaptiveExtraction = detected === 'youtube' && !fastHlsOnlyProbe
    let fallbackHeight: number | undefined
    let network = routeNetwork
    let attemptController: AbortController | undefined
    if (routeNetwork.media) {
      attemptController = new AbortController()
      network = { ...routeNetwork, signal: routeNetwork.signal ? AbortSignal.any([attemptController.signal, routeNetwork.signal]) : attemptController.signal }
    }
    const pending: PendingAttempt = { generation, selection: previousSlot?.selection, request: attemptController }
    this.pendingAttempts.set(role, pending)

    const releasePendingOnly = () => {
      if (this.pendingAttempts.get(role) === pending) this.pendingAttempts.delete(role)
    }
    const abortAndReleasePending = async () => {
      releasePendingOnly()
      pending.cancelWait?.()
      pending.request?.abort()
      await pending.discard?.()
      await this.stopUncommittedDirect(role, generation)
    }

    if (detected === 'youtube' && this.deps.ensureTools) {
      try {
        await this.awaitBounded(network, needsAdaptiveExtraction, this.deps.ensureTools(detected))
      } catch (error) {
        await abortAndReleasePending()
        if (generation !== this.latestGenerations.get(role) || this.disposed) return cancelled()
        if (error instanceof StreamFailureError) return failedResult(tagPageFailure(error.failure))
        throw error
      }
    }
    if (generation !== this.latestGenerations.get(role) || this.disposed) {
      await abortAndReleasePending()
      return cancelled()
    }

    const reuseYoutubeCache = Boolean(options.reuseYoutubeCache)
    const cachedEntry = reuseYoutubeCache && detected === 'youtube' ? this.youtubeCache.get(role) : undefined
    let usedYoutubeCache = false
    let activeCachedEntry: CachedYouTubeMetadata | undefined
    let first: ResolveResult | undefined
    let candidateAuthProof: YouTubeAuthProof | undefined
    let candidateIpv4: { preferred: boolean; strict: boolean } | undefined
    if (cachedEntry) {
      const preCheckOk = this.isYouTubeCacheEntryLive(role, cachedEntry)
        && sameSource?.channel === cachedEntry.channel
        && mediaNetworkConfigKey(network, cacheExtra) === cachedEntry.mediaConfigKey
      if (!preCheckOk) {
        this.youtubeCache.delete(role)
      } else {
        let authNow: string | null
        let preRoutesOk: boolean
        try {
          [authNow, preRoutesOk] = await this.awaitWithDeadline(
            Promise.all([
              this.youtubeAuthKey(),
              verifyYouTubeCachedRoutes(network, cachedEntry, cachedEntry.streamUrls, cacheExtra),
            ]),
            AUTH_VERIFY_TIMEOUT_MS,
            network.signal,
          )
        } catch (error) {
          await abortAndReleasePending()
          if (generation !== this.latestGenerations.get(role) || this.disposed) return cancelled()
          return failedResult(tagPageFailure(classifyNetworkFailure(error, 'resolve')))
        }
        if (generation !== this.latestGenerations.get(role) || this.disposed) {
          await abortAndReleasePending()
          return cancelled()
        }
        const stillValidAfterPreCheck = this.isYouTubeCacheEntryLive(role, cachedEntry)
          && authNow !== null
          && cachedEntry.authKey === authNow
          && preRoutesOk
        if (!stillValidAfterPreCheck) {
          this.youtubeCache.delete(role)
        } else if (!needsAdaptiveExtraction || cachedEntry.adaptiveExtracted) {
          try {
            const candidate = await this.resolveInput(input, platform, quality, preferAdaptive, false, confirmedRoom, network, diagnostic, direct, 0, {
              disableDolby: options.disableDolby,
              excludeFormats: options.excludeFormats,
              preferHardwareCodecs,
              preferHighestQuality: options.preferHighestQuality,
              compactStream: options.compactStream,
              excludeVideoCodecs: options.excludeVideoCodecs,
              youtubeMetadata: { info: cachedEntry.info },
            })
            if (generation !== this.latestGenerations.get(role) || this.disposed) {
              await abortAndReleasePending()
              return cancelled()
            }
            if (candidate.ok && hasFreshYouTubeUrls(candidate.stream, Date.now())) {
              const targetUrls = youtubeStreamMediaUrls(candidate.stream)
              const [authAfterHit, targetRoutesOk] = await this.awaitWithDeadline(
                Promise.all([
                  this.youtubeAuthKey(),
                  verifyYouTubeCachedRoutes(network, cachedEntry, targetUrls, cacheExtra),
                ]),
                AUTH_VERIFY_TIMEOUT_MS,
                network.signal,
              )
              if (generation !== this.latestGenerations.get(role) || this.disposed) {
                await abortAndReleasePending()
                return cancelled()
              }
              if (this.isYouTubeCacheEntryLive(role, cachedEntry)
                && authAfterHit !== null
                && authAfterHit === cachedEntry.authKey
                && targetRoutesOk) {
                first = candidate
                usedYoutubeCache = true
                activeCachedEntry = cachedEntry
                candidateAuthProof = {
                  authGeneration: cachedEntry.authGeneration,
                  authKey: cachedEntry.authKey,
                  authSignal: cachedEntry.authSignal,
                }
                candidateIpv4 = cachedEntry.ipv4Preferred
                  ? { preferred: true, strict: Boolean(cachedEntry.ipv4Strict) }
                  : undefined
              } else {
                this.youtubeCache.delete(role)
              }
            } else {
              this.youtubeCache.delete(role)
            }
          } catch (error) {
            this.youtubeCache.delete(role)
            if (generation !== this.latestGenerations.get(role) || this.disposed) {
              await abortAndReleasePending()
              return cancelled()
            }
            if (error instanceof StreamFailureError) {
              await abortAndReleasePending()
              return failedResult(tagPageFailure(error.failure))
            }
          }
        }
      }
    }
    if (!first) {
      if (detected === 'youtube' && !reuseYoutubeCache) this.youtubeCache.delete(role)
      let capturedInfo: unknown
      let usedAdaptiveExtraction = needsAdaptiveExtraction
      const maxAuthExtractAttempts = options.authRetried ? 1 : 2
      for (let authExtractAttempt = 0; authExtractAttempt < maxAuthExtractAttempts; authExtractAttempt++) {
        capturedInfo = undefined
        candidateAuthProof = undefined
        candidateIpv4 = undefined
        usedAdaptiveExtraction = needsAdaptiveExtraction
        const authGenBefore = this.youtubeAuthGeneration
        let youtubeAuthBefore: string | null = null
        if (detected === 'youtube') {
          youtubeAuthBefore = await this.youtubeAuthKeyBounded(network.signal, AUTH_VERIFY_TIMEOUT_MS)
          if (generation !== this.latestGenerations.get(role) || this.disposed) {
            await abortAndReleasePending()
            return cancelled()
          }
          if (youtubeAuthBefore === null) {
            this.youtubeCache.delete(role)
            if (authExtractAttempt + 1 < maxAuthExtractAttempts) continue
            await abortAndReleasePending()
            return cancelled()
          }
        }
        try {
          first = await this.runWithExtractionGuard(network, usedAdaptiveExtraction, guardedNetwork =>
            this.resolveInput(input, platform, quality, preferAdaptive, false, confirmedRoom, guardedNetwork, diagnostic, direct, 0, {
              disableDolby: options.disableDolby,
              excludeFormats: options.excludeFormats,
              preferHardwareCodecs,
              preferHighestQuality: options.preferHighestQuality,
              compactStream: options.compactStream,
              excludeVideoCodecs: options.excludeVideoCodecs,
              ...(detected === 'youtube' ? { youtubeAdaptive: usedAdaptiveExtraction } : {}),
              youtubeMetadata: { onInfo: info => { capturedInfo = info } },
            }),
          )
          // If a fast <=1080p HLS probe yields no playable HLS formats (adaptive-only broadcast)
          // or only HLS tiers above the requested height/fps ceiling (e.g. 1440p HLS only),
          // retry once with adaptive extraction enabled before failing.
          if (fastHlsOnlyProbe && !first.ok && isYouTubeHlsFallbackEligible(first.failure)
            && generation === this.latestGenerations.get(role) && !this.disposed) {
            capturedInfo = undefined
            usedAdaptiveExtraction = true
            first = await this.runWithExtractionGuard(network, true, guardedNetwork =>
              this.resolveInput(input, platform, quality, preferAdaptive, false, confirmedRoom, guardedNetwork, diagnostic, direct, 0, {
                disableDolby: options.disableDolby,
                excludeFormats: options.excludeFormats,
                preferHardwareCodecs,
                preferHighestQuality: options.preferHighestQuality,
                compactStream: options.compactStream,
                excludeVideoCodecs: options.excludeVideoCodecs,
                youtubeAdaptive: true,
                youtubeMetadata: { onInfo: info => { capturedInfo = info } },
              }),
            )
          }
        } catch (error) {
          await abortAndReleasePending()
          if (generation !== this.latestGenerations.get(role) || this.disposed) return cancelled()
          if (error instanceof ProxyError && error.reason !== 'dns-failed') throw error
          return failedResult(tagPageFailure(classifyNetworkFailure(error, 'resolve')))
        }
        if (generation !== this.latestGenerations.get(role) || this.disposed) {
          await abortAndReleasePending()
          return cancelled()
        }
        if (!first.ok || first.stream.platform !== 'youtube') break
        const binding = getYouTubeExtractionBinding(capturedInfo)
        const proof: YouTubeAuthProof = {
          authGeneration: authGenBefore,
          authKey: youtubeAuthBefore,
          authSignal: binding?.authSignal,
        }
        const authAfter = await this.youtubeAuthKeyBounded(network.signal, AUTH_VERIFY_TIMEOUT_MS)
        if (generation !== this.latestGenerations.get(role) || this.disposed) {
          await abortAndReleasePending()
          return cancelled()
        }
        const authUnverifiableOrChanged = youtubeAuthBefore === null
          || authAfter === null
          || authAfter !== youtubeAuthBefore
          || !this.isYouTubeAuthProofLive(proof)
          || Boolean(binding?.cookiesInvalidated)
        if (authUnverifiableOrChanged) {
          this.youtubeCache.delete(role)
          if (authExtractAttempt + 1 < maxAuthExtractAttempts) {
            first = undefined
            continue
          }
          await abortAndReleasePending()
          return cancelled()
        }
        const hasAdaptiveInInfo = capturedInfo !== undefined && youtubeAdaptiveFormats(capturedInfo, 0).length > 0
        const effectiveAdaptiveExtracted = Boolean(first.stream.adaptive)
          || (usedAdaptiveExtraction && (hasAdaptiveInInfo || (binding ? binding.adaptiveAttempted : true)))
        if (capturedInfo !== undefined) {
          // Optional cache write is strictly bounded and never blocks or writes back after timeout.
          await this.storeYouTubeMetadataCacheBounded(
            role,
            first.stream,
            capturedInfo,
            network,
            authGenBefore,
            youtubeAuthBefore,
            effectiveAdaptiveExtracted,
            () => generation === this.latestGenerations.get(role) && !this.disposed,
            cacheExtra,
          )
          if (generation !== this.latestGenerations.get(role) || this.disposed) {
            await abortAndReleasePending()
            return cancelled()
          }
          // Re-verify auth after cache route snapshotting so a concurrent logout/import
          // cannot let an old-account candidate slip into prepare().
          const stillAuthValid = await this.verifyYouTubeAuthProof(proof, network.signal, AUTH_VERIFY_TIMEOUT_MS)
          if (generation !== this.latestGenerations.get(role) || this.disposed) {
            await abortAndReleasePending()
            return cancelled()
          }
          if (!stillAuthValid) {
            this.youtubeCache.delete(role)
            if (authExtractAttempt + 1 < maxAuthExtractAttempts) {
              first = undefined
              continue
            }
            await abortAndReleasePending()
            return cancelled()
          }
        }
        candidateAuthProof = proof
        candidateIpv4 = binding?.ipv4Preferred
          ? { preferred: true, strict: binding.ipv4Strict }
          : undefined
        break
      }
      if (!first) {
        await abortAndReleasePending()
        return cancelled()
      }
    }

    // A previously offered adaptive id can disappear when provider setup falls back
    // to the old extractor mode. Preserve playback instead of rejecting that switch.
    if (!first.ok && first.failure.code === 'unsupported-url' && detected === 'youtube' && requestedAdaptive?.height) {
      fallbackHeight = requestedAdaptive.height
      this.youtubeCache.delete(role)
      const fallbackAuthGen = this.youtubeAuthGeneration
      const fallbackAuthKey = await this.youtubeAuthKeyBounded(network.signal, AUTH_VERIFY_TIMEOUT_MS)
      if (generation !== this.latestGenerations.get(role) || this.disposed || fallbackAuthKey === null) {
        await abortAndReleasePending()
        return cancelled()
      }
      let fallbackInfo: unknown
      try {
        first = await this.runWithExtractionGuard(network, false, guardedNetwork =>
          this.resolveInput(input, platform, 'auto', false, true, undefined, guardedNetwork, diagnostic, undefined, 0, {
            preferHardwareCodecs,
            excludeVideoCodecs: options.excludeVideoCodecs,
            youtubeMetadata: { onInfo: info => { fallbackInfo = info } },
          }),
        )
      } catch (error) {
        await abortAndReleasePending()
        if (generation !== this.latestGenerations.get(role) || this.disposed) return cancelled()
        if (error instanceof ProxyError && error.reason !== 'dns-failed') throw error
        return failedResult(tagPageFailure(classifyNetworkFailure(error, 'resolve')))
      }
      if (first.ok && first.stream.platform === 'youtube') {
        const fbBinding = getYouTubeExtractionBinding(fallbackInfo)
        candidateAuthProof = {
          authGeneration: fallbackAuthGen,
          authKey: fallbackAuthKey,
          authSignal: fbBinding?.authSignal,
        }
        candidateIpv4 = fbBinding?.ipv4Preferred
          ? { preferred: true, strict: fbBinding.ipv4Strict }
          : undefined
        if (fbBinding?.cookiesInvalidated || !(await this.verifyYouTubeAuthProof(candidateAuthProof, network.signal, AUTH_VERIFY_TIMEOUT_MS))) {
          await abortAndReleasePending()
          return cancelled()
        }
      }
    }
    if (generation !== this.latestGenerations.get(role) || this.disposed) {
      await abortAndReleasePending()
      return cancelled()
    }
    if (!first.ok) {
      await abortAndReleasePending()
      return {
        ...first,
        failure: {
          ...first.failure,
          stage: first.failure.stage ?? 'resolve',
          reason: first.failure.reason ?? first.failure.code,
          ...(first.failure.status ? { source: first.failure.source ?? 'page' } : {}),
        },
      }
    }

    // Buffer-preserving no-op downgrade: upstream returned the exact same rendition already playing,
    // AND the active buffer is still genuinely alive (never preserve a failed/stopped buffer).
    const liveSlot = this.activeSlots.get(role)
    if (options.preserveOnNoopSwitch && previousSlot && liveSlot === previousSlot
      && this.isActiveSlotHealthy(role, previousSlot) && sameSource
      && quality && first.stream.quality !== undefined && first.stream.quality !== quality
      && first.stream.quality === previousSlot.selection.stream.quality
      && Boolean(first.stream.adaptive) === Boolean(previousSlot.selection.stream.adaptive)
      && first.stream.videoCodec === previousSlot.selection.stream.videoCodec
      && first.stream.audioCodec === previousSlot.selection.stream.audioCodec) {
      releasePendingOnly()
      previousSlot.selection.stream = {
        ...previousSlot.selection.stream,
        qualities: first.stream.qualities,
        notes: first.stream.notes,
      }
      const updatedPublic: ResolvedStream = {
        ...previousSlot.publicStream,
        qualities: first.stream.qualities,
        notes: first.stream.notes ?? [],
      }
      previousSlot.publicStream = updatedPublic
      return { ok: true, stream: structuredClone(updatedPublic) }
    }

    if (detected !== 'youtube' && this.deps.ensureTools) {
      try {
        await this.awaitBounded(network, false, this.deps.ensureTools(detected))
      } catch (error) {
        await abortAndReleasePending()
        if (generation !== this.latestGenerations.get(role) || this.disposed) return cancelled()
        if (error instanceof StreamFailureError) return failedResult(tagPageFailure(error.failure))
        throw error
      }
    }
    if (generation !== this.latestGenerations.get(role) || this.disposed) {
      await abortAndReleasePending()
      return cancelled()
    }

    let currentFirst = first
    let currentQuality = quality
    const triedHuyaQualities = options.excludedHuyaQualities ?? new Set<string>()
    const huyaBudget: FallbackBudget = options.huyaFallbackBudget ?? { remaining: MAX_HUYA_AUTH_FALLBACKS }
    if (currentFirst.stream.platform === 'huya') {
      if (currentFirst.stream.quality !== undefined) triedHuyaQualities.add(currentFirst.stream.quality)
      if (currentQuality && currentQuality !== 'auto') triedHuyaQualities.add(currentQuality)
    }
    let deniedHuyaLabel = options.deniedHuyaLabel
    let deniedHuyaReason: 'auth' | 'unavailable' | undefined = options.deniedHuyaReason ?? (options.deniedHuyaLabel ? 'auth' : undefined)

    let biliDisableDolby = Boolean(options.disableDolby)
    const biliExcludeFormats = new Set<'fmp4' | 'ts' | 'flv'>(options.excludeFormats ?? [])
    const triedBiliQualities = new Set<string>()
    const failedBiliQualities = new Set<string>()
    if (currentFirst.stream.platform === 'bilibili') {
      if (currentFirst.stream.quality !== undefined) triedBiliQualities.add(currentFirst.stream.quality)
      if (currentQuality && currentQuality !== 'auto') triedBiliQualities.add(currentQuality)
    }
    const biliBudget: FallbackBudget = { remaining: MAX_BILIBILI_CODEC_FALLBACKS }
    let biliMaxQualityNumeric: number | undefined
    let biliCodecNoticeLabel: string | undefined

    for (;;) {
      const attemptFirst = currentFirst
      // Pin Huya/Douyin/Douyu resolved quality ID across reconnect CDN/protocol rotations so auto never drifts tiers mid-attempt.
      const pinnedDouyinAuto = attemptFirst.stream.platform === 'douyin'
        && (!currentQuality || currentQuality === 'auto')
        && Boolean(attemptFirst.stream.quality)
      const pinnedDouyuAuto = attemptFirst.stream.platform === 'douyu'
        && (options.preferHighestQuality === true || options.compactStream === true)
        && (!currentQuality || currentQuality === 'auto')
        && Boolean(attemptFirst.stream.quality)
      const pinnedAutoTier = (attemptFirst.stream.platform === 'huya' || pinnedDouyinAuto || pinnedDouyuAuto)
        && (!currentQuality || currentQuality === 'auto')
        && Boolean(attemptFirst.stream.quality)
      const attemptQuality = pinnedAutoTier && attemptFirst.stream.quality
        ? attemptFirst.stream.quality
        : currentQuality
      let attemptActive = true
      let attemptCommitted = false
      let initial = true
      let reconnectAttempt = 0
      let downgradedToHls = Boolean(fallbackHeight)
      let reconnectTargetQuality = attemptQuality
      let reconnectCapFallback: string | undefined
      let publishedDowngradedToHls = downgradedToHls
      let publishedReconnectTargetQuality = reconnectTargetQuality
      let publishedReconnectCapFallback = reconnectCapFallback
      let unpublishedStrategyAuthProof: YouTubeAuthProof | undefined
      const restorePublishedStrategy = () => {
        downgradedToHls = publishedDowngradedToHls
        reconnectTargetQuality = publishedReconnectTargetQuality
        reconnectCapFallback = publishedReconnectCapFallback
        unpublishedStrategyAuthProof = undefined
      }
      let hasPublishedSegment = false
      let publishedLowLatency: boolean | undefined
      const biliPostPublishExcludedFormats = new Set<'fmp4' | 'ts' | 'flv'>()
      let biliPostPublishGuardLatched = false
      let biliUnstableFormat: 'fmp4' | 'ts' | 'flv' | undefined
      let biliUnstableFormatFailures = 0
      let biliFormatCycleOffset = 0
      let biliCurrentRunFormat: 'fmp4' | 'ts' | 'flv' | undefined
      let publishedBiliQualityNumeric: number | undefined
      let publishedBiliQualityId: string | undefined
      let publishedBiliVideoCodec: VideoCodec | 'avc' | undefined
      let publishedBiliAudioCodec: 'eac3' | undefined
      const triedHuyaEndpoints = new Set<string>()
      const huyaUnstableEndpoints = new Set<string>()
      let huyaUnstableFailures = 0
      let huyaSawMediaAuthDenied = false
      let huyaCurrentRunEndpoint: string | undefined
      let huyaPendingFallback: {
        fromLabel: string
        authDenied: boolean
        quality: string
        triedEndpoints: Set<string>
        sawAuthDenied: boolean
      } | undefined
      const failedFormatIds = new Set<string>()
      let lastResolvedFormatId: string | undefined = attemptFirst.stream.platform === 'youtube' ? attemptFirst.stream.quality : undefined
      let latestPublishedUrl: string | undefined
      let latestPublishedRouteGen: string | undefined
      let lastResolvedStream: ResolvedStream = attemptFirst.stream
      let activeRunAuthProof: YouTubeAuthProof | undefined = candidateAuthProof
      const effectiveRetainSeconds = options.compactStream && isExtraStreamId(role)
        ? (options.retainSeconds !== undefined
          ? Math.min(options.retainSeconds, COMPACT_EXTRA_RETAIN_SECONDS)
          : COMPACT_EXTRA_RETAIN_SECONDS)
        : options.retainSeconds
      const selection: Selection = {
        input,
        platform,
        quality: attemptQuality,
        preferAdaptive,
        ...(options.preferHighestQuality !== undefined ? { preferHighestQuality: options.preferHighestQuality } : {}),
        ...(options.compactStream !== undefined ? { compactStream: options.compactStream } : {}),
        ...(options.retainSeconds !== undefined ? { retainSeconds: options.retainSeconds } : {}),
        ...(options.excludeVideoCodecs?.length ? { excludeVideoCodecs: [...options.excludeVideoCodecs] } : {}),
        ...(direct ? { direct } : {}),
        stream: retainAdaptiveQualities(sameSource, attemptFirst.stream),
      }
      pending.selection = selection
      const reconnectInput = attemptFirst.stream.platform === 'youtube' && /^[A-Za-z0-9_-]{11}$/.test(attemptFirst.stream.channel)
        ? `https://www.youtube.com/watch?v=${attemptFirst.stream.channel}` : input
      let notifyDeterministicRefusal: ((failure: StreamFailure) => void) | undefined
      let notifyAuthChanged: (() => void) | undefined
      let detachRunAuthWatcher: (() => void) | undefined
      const initialRtmpParsed = attemptFirst.stream.platform === 'direct' && isRtmpScheme(attemptFirst.stream.url)
        ? parseRtmpUrl(attemptFirst.stream.url)
        : undefined
      const rtmpAccess: MediaAccess | undefined = initialRtmpParsed?.ok
        ? (attemptFirst.stream.mediaAccess ?? mediaEntry(initialRtmpParsed.url.href))
        : undefined
      const rtmpRedirectState: RtmpRedirectState | undefined = initialRtmpParsed?.ok
        ? createRtmpRedirectState(initialRtmpParsed.url)
        : undefined
      let rtmpTargetUrl: string | undefined = initialRtmpParsed?.ok ? initialRtmpParsed.url.href : undefined
      let rtmpRedirected = false

      const prepare = async (hlsOnly = false, resolveOptions?: BufferResolveOptions): Promise<BufferInput> => {
        detachRunAuthWatcher?.()
        detachRunAuthWatcher = undefined
        if (resolveOptions?.resetFailures) {
          failedFormatIds.clear()
        } else if (hlsOnly && resolveOptions?.excludeFailed && lastResolvedFormatId) {
          failedFormatIds.add(lastResolvedFormatId)
        }
        const reuse = initial && !hlsOnly
        const reconnect = !reuse && detected === 'youtube' ? this.deps.diagnostics?.begin(role, hlsOnly ? 'hls-recovery' : 'reconnect') : undefined
        const stillOwned = () => attemptActive && !this.disposed && (
          attemptCommitted
            ? this.activeSlots.get(role)?.generation === generation
            : this.latestGenerations.get(role) === generation
        )
        const rejectStaleAuth = () => {
          this.youtubeCache.delete(role)
          if (!attemptCommitted) notifyAuthChanged?.()
          throw new AuthChangedError()
        }
        let resolved: ResolveResult
        let capturedInfo: unknown
        let reconnectAuthGenBefore = this.youtubeAuthGeneration
        let reconnectAuthBefore: string | null = null
        let usedFallbackTarget: string | undefined
        if (!reuse && detected === 'youtube') this.youtubeCache.delete(role)
        if (unpublishedStrategyAuthProof && !this.isYouTubeAuthProofLive(unpublishedStrategyAuthProof)) {
          restorePublishedStrategy()
        }
        let forcedHlsOnly = hlsOnly || downgradedToHls
        let preferFastHlsReconnect = !forcedHlsOnly && detected === 'youtube' && !selection.stream.adaptive && !effectiveLowBitrate
        let usedAdaptiveReconnect = detected === 'youtube' && !forcedHlsOnly && !preferFastHlsReconnect
        try {
          if (reuse && detected === 'youtube') {
            if (!(await this.verifyYouTubeAuthProof(candidateAuthProof, network.signal, AUTH_VERIFY_TIMEOUT_MS))) rejectStaleAuth()
            if (!stillOwned()) throw new Error('片源操作已取消')
          }
          if (!reuse && detected === 'youtube') {
            for (let snapAttempt = 0; snapAttempt < 2; snapAttempt++) {
              reconnectAuthGenBefore = this.youtubeAuthGeneration
              reconnectAuthBefore = await this.youtubeAuthKeyBounded(network.signal, AUTH_VERIFY_TIMEOUT_MS)
              if (!stillOwned()) throw new Error('片源操作已取消')
              if (reconnectAuthBefore === null) rejectStaleAuth()
              if (this.youtubeAuthGeneration === reconnectAuthGenBefore) break
            }
            if (this.youtubeAuthGeneration !== reconnectAuthGenBefore) rejectStaleAuth()
            // Re-check any unpublished strategy bound to a prior run's auth proof AFTER awaiting
            // the auth snapshot so an account change after detaching the old listener still rolls back.
            if (unpublishedStrategyAuthProof && (
              !this.isYouTubeAuthProofLive(unpublishedStrategyAuthProof)
              || unpublishedStrategyAuthProof.authKey !== reconnectAuthBefore
            )) {
              restorePublishedStrategy()
              forcedHlsOnly = hlsOnly || downgradedToHls
              preferFastHlsReconnect = !forcedHlsOnly && detected === 'youtube' && !selection.stream.adaptive && !effectiveLowBitrate
              usedAdaptiveReconnect = detected === 'youtube' && !forcedHlsOnly && !preferFastHlsReconnect
            }
          }
          const targetQuality = forcedHlsOnly && detected === 'youtube'
            ? youtubeHlsFallbackQuality(reconnectTargetQuality, selection.stream.qualities, reconnectCapFallback, failedFormatIds)
            : (forcedHlsOnly ? 'auto' : reconnectTargetQuality)
          if (reuse) {
            resolved = attemptFirst
          } else {
            const lastRun = resolveOptions?.lastRun
            const biliInlineFormatFallbackAllowed = attemptFirst.stream.platform === 'bilibili'
              && (attemptCommitted || hasPublishedSegment)
              && publishedLowLatency === false
            let biliSwitchedFormat = false
            if (biliInlineFormatFallbackAllowed && lastRun) {
              if (lastRun.stable) {
                biliPostPublishGuardLatched = false
                biliUnstableFormat = undefined
                biliUnstableFormatFailures = 0
                biliFormatCycleOffset = 0
              } else if (biliCurrentRunFormat && isBilibiliPostPublishFormatFallbackFailure(lastRun)) {
                // Non-blamable local DNS/proxy failures are intentionally ignored without advancing or erasing upstream counts.
                if (biliUnstableFormat === biliCurrentRunFormat) {
                  biliUnstableFormatFailures += 1
                } else {
                  biliUnstableFormat = biliCurrentRunFormat
                  biliUnstableFormatFailures = 1
                }
                if (biliUnstableFormatFailures >= BILIBILI_POST_PUBLISH_FORMAT_FALLBACK_FAILURES) {
                  biliPostPublishExcludedFormats.add(biliCurrentRunFormat)
                  biliPostPublishGuardLatched = true
                  biliUnstableFormat = undefined
                  biliUnstableFormatFailures = 0
                  biliSwitchedFormat = true
                }
              }
            }
            const attemptIndex = (() => {
              if (lastRun?.stable) {
                reconnectAttempt = 0
                return 0
              }
              if (biliSwitchedFormat) {
                reconnectAttempt = biliFormatCycleOffset
                return biliFormatCycleOffset
              }
              if (lastRun?.reason === 'source-resolve-failed') {
                return reconnectAttempt
              }
              return ++reconnectAttempt
            })()
            const hasHuyaFallbackCandidates = (qualities: readonly QualityOption[] | undefined, extraExcluded?: string): boolean => {
              if (huyaBudget.remaining <= 0) return false
              const excluded = new Set(triedHuyaQualities)
              if (extraExcluded && extraExcluded !== 'auto') excluded.add(extraExcluded)
              return orderHuyaFallbackQualities(
                qualities ?? [],
                excluded,
                false,
                false,
                options.preferHighestQuality === true,
              ).length > 0
            }
            if (attemptFirst.stream.platform === 'huya' && lastRun) {
              if (lastRun.stable) {
                huyaUnstableEndpoints.clear()
                huyaUnstableFailures = 0
                huyaSawMediaAuthDenied = false
              } else if (huyaCurrentRunEndpoint && isPostPublishQualityFallbackFailure(lastRun.reason, lastRun.observedMedia, lastRun.failure)) {
                const authDenied = Boolean(lastRun.failure && isMediaAuthDeniedFailure(lastRun.failure))
                if (huyaPendingFallback) {
                  huyaPendingFallback.triedEndpoints.add(huyaCurrentRunEndpoint)
                  if (authDenied) huyaPendingFallback.sawAuthDenied = true
                } else if (isHuyaRestrictedStream(lastResolvedStream, reconnectTargetQuality)) {
                  huyaUnstableFailures += 1
                  if (authDenied) huyaSawMediaAuthDenied = true
                  if (authDenied || (lastResolvedStream.cdnLineCount ?? 1) > 1 || huyaUnstableFailures >= 2) {
                    huyaUnstableEndpoints.add(huyaCurrentRunEndpoint)
                  }
                }
              }
            }
            const huyaQualityCandidates = lastResolvedStream.qualities ?? selection.stream.qualities ?? attemptFirst.stream.qualities
            const huyaActiveQualityId = huyaPendingFallback?.quality ?? lastResolvedStream.quality ?? targetQuality
            // Only allow inline reconnect fallback once committed (or after first segment on an initial load
            // waiting for startup cushion); never bypass pre-commit switchQuality (`allowHuyaAuthFallback: false`).
            const huyaInlineFallbackAllowed = attemptCommitted || (hasPublishedSegment && options.allowHuyaAuthFallback !== false)
            const huyaRestrictedPostCommit = huyaInlineFallbackAllowed
              && attemptFirst.stream.platform === 'huya'
              && !huyaPendingFallback
              && isHuyaRestrictedStream(lastResolvedStream, targetQuality)
            const huyaCanPostCommitFallback = huyaInlineFallbackAllowed
              && attemptFirst.stream.platform === 'huya'
              && hasHuyaFallbackCandidates(huyaQualityCandidates, huyaActiveQualityId)
            const huyaForcePostCommitFallback = Boolean(
              resolveOptions?.forceQualityFallback
              && huyaRestrictedPostCommit
              && huyaCanPostCommitFallback,
            )
            const effectiveTargetQuality = huyaPendingFallback ? huyaPendingFallback.quality : targetQuality
            const huyaExcludeEndpoints = attemptFirst.stream.platform !== 'huya'
              ? undefined
              : !hasPublishedSegment
                ? (triedHuyaEndpoints.size > 0 ? triedHuyaEndpoints : undefined)
                : huyaPendingFallback
                  ? (huyaPendingFallback.triedEndpoints.size > 0 ? huyaPendingFallback.triedEndpoints : undefined)
                  : (huyaRestrictedPostCommit && huyaCanPostCommitFallback && huyaUnstableEndpoints.size > 0
                    ? huyaUnstableEndpoints
                    : undefined)
            const biliFormatFallbackActive = biliInlineFormatFallbackAllowed && biliPostPublishExcludedFormats.size > 0
            const biliPostPublishCompatibilityGuard = biliInlineFormatFallbackAllowed
              && (biliPostPublishExcludedFormats.size > 0 || biliPostPublishGuardLatched)
              && (publishedBiliQualityNumeric !== undefined || publishedBiliVideoCodec !== undefined)
            const buildBiliExcludeFormats = (): ReadonlySet<'fmp4' | 'ts' | 'flv'> => (
              biliPostPublishExcludedFormats.size > 0
                ? new Set([...biliExcludeFormats, ...biliPostPublishExcludedFormats])
                : biliExcludeFormats
            )
            const biliStrictCompatConstraints = biliFormatFallbackActive
              ? {
                  ...(publishedBiliVideoCodec === 'avc' || publishedBiliVideoCodec === 'hevc'
                    ? { requiredVideoCodec: publishedBiliVideoCodec, preferredVideoCodec: publishedBiliVideoCodec }
                    : {}),
                  requiredAudioCodec: (publishedBiliAudioCodec === 'eac3' ? 'eac3' : 'aac') as 'aac' | 'eac3',
                  ...(publishedBiliQualityNumeric !== undefined ? { maxQuality: publishedBiliQualityNumeric } : {}),
                }
              : {}
            const biliHardCeilingConstraints = biliPostPublishCompatibilityGuard
              ? {
                  ...(publishedBiliVideoCodec === 'avc' || publishedBiliVideoCodec === 'hevc'
                    ? { preferredVideoCodec: publishedBiliVideoCodec }
                    : {}),
                  ...(publishedBiliQualityNumeric !== undefined ? { maxQuality: publishedBiliQualityNumeric } : {}),
                }
              : {}
            const biliActiveConstraints = biliFormatFallbackActive
              ? biliStrictCompatConstraints
              : biliHardCeilingConstraints
            const effectiveBiliTargetQuality = (() => {
              if (!biliPostPublishCompatibilityGuard || !publishedBiliQualityId) return effectiveTargetQuality
              const targetNum = Number(effectiveTargetQuality)
              if (
                !effectiveTargetQuality
                || effectiveTargetQuality === 'auto'
                || (publishedBiliQualityNumeric !== undefined && Number.isFinite(targetNum) && targetNum > publishedBiliQualityNumeric)
              ) {
                return publishedBiliQualityId
              }
              return effectiveTargetQuality
            })()
            const effectivePreferHighestQuality = biliPostPublishCompatibilityGuard ? false : options.preferHighestQuality
            const canFallbackDouyuAuto = detected === 'douyu' && pinnedDouyuAuto
              && Boolean(targetQuality) && targetQuality !== 'auto' && targetQuality !== '0'
            let douyuPinnedError: unknown
            if (huyaForcePostCommitFallback) {
              resolved = {
                ok: false,
                failure: {
                  code: 'needs-manual-url',
                  reason: 'huya-no-untried-cdn',
                  message: '虎牙当前画质暂无其他可用线路',
                },
              }
            } else {
              try {
                resolved = await this.runWithExtractionGuard(network, usedAdaptiveReconnect, guardedNetwork =>
                  this.resolveInput(reconnectInput, platform, effectiveBiliTargetQuality, forcedHlsOnly ? false : preferAdaptive, forcedHlsOnly, selection.stream.sourceRoom, guardedNetwork, reconnect ?? diagnostic, selection.direct, attemptIndex, {
                    disableDolby: biliDisableDolby,
                    excludeFormats: biliFormatFallbackActive ? buildBiliExcludeFormats() : biliExcludeFormats,
                    ...biliActiveConstraints,
                    preferHardwareCodecs,
                    preferHighestQuality: effectivePreferHighestQuality,
                    compactStream: options.compactStream,
                    excludeVideoCodecs: options.excludeVideoCodecs,
                    ...(detected === 'youtube' && forcedHlsOnly && failedFormatIds.size > 0
                      ? { excludeFormatIds: failedFormatIds }
                      : {}),
                    ...(huyaExcludeEndpoints ? { excludeEndpoints: huyaExcludeEndpoints } : {}),
                    ...(detected === 'youtube' ? { youtubeAdaptive: usedAdaptiveReconnect } : {}),
                    ...(detected === 'youtube' ? { youtubeMetadata: { onInfo: info => { capturedInfo = info } } } : {}),
                  }),
                )
              } catch (error) {
                const detail = error instanceof StreamFailureError && error.failure.detail && typeof error.failure.detail === 'object'
                  ? error.failure.detail as { name?: unknown }
                  : undefined
                if (!canFallbackDouyuAuto || !stillOwned() || network.signal?.aborted
                  || (error instanceof Error && error.name === 'AbortError') || detail?.name === 'AbortError') {
                  throw error
                }
                douyuPinnedError = error
                resolved = { ok: false, failure: { code: 'upstream-error', message: '原画质暂不可用' } }
              }
            }
            // Post-publish Bilibili compatibility guard & format-fallback self-lock reset:
            // keep established quality ceiling and video/audio codecs across ALL post-publish
            // non-low-latency reconnects (including exhaustion re-queries and later retries),
            // while probing remaining containers within a strict bound and advancing
            // `biliFormatCycleOffset` when exhausted so multi-CDN formats reach later CDN slots.
            const isHardRejectedBiliPostPublishStream = (stream: ResolvedStream): boolean => {
              if (publishedBiliQualityNumeric !== undefined) {
                const actualNum = Number(stream.quality)
                if (Number.isFinite(actualNum) && actualNum > publishedBiliQualityNumeric) return true
              }
              if (stream.inputContainer === 'flv' && stream.audioCodec === 'eac3') return true
              return false
            }
            const isIncompatibleBiliPostPublishStream = (stream: ResolvedStream): boolean =>
              isHardRejectedBiliPostPublishStream(stream)
              || (publishedBiliVideoCodec !== undefined && (stream.videoCodec ?? 'avc') !== publishedBiliVideoCodec)
              || publishedBiliAudioCodec !== stream.audioCodec
            const isFormatExhaustedResult = (res: ResolveResult): boolean =>
              !res.ok && (res.failure.code === 'needs-manual-url' || res.failure.code === 'unsupported-url')
            if (biliFormatFallbackActive && stillOwned()) {
              let probes = 0
              while (resolved.ok && isIncompatibleBiliPostPublishStream(resolved.stream) && probes < MAX_BILIBILI_POST_PUBLISH_FORMAT_PROBES && stillOwned()) {
                probes += 1
                if (resolved.stream.inputContainer) {
                  biliPostPublishExcludedFormats.add(resolved.stream.inputContainer)
                } else {
                  break
                }
                resolved = await this.runWithExtractionGuard(network, false, guardedNetwork =>
                  this.resolveInput(reconnectInput, platform, effectiveBiliTargetQuality, preferAdaptive, false, selection.stream.sourceRoom, guardedNetwork, reconnect ?? diagnostic, selection.direct, biliFormatCycleOffset, {
                    disableDolby: biliDisableDolby,
                    excludeFormats: buildBiliExcludeFormats(),
                    ...biliStrictCompatConstraints,
                    preferHardwareCodecs,
                    preferHighestQuality: false,
                    compactStream: options.compactStream,
                    excludeVideoCodecs: options.excludeVideoCodecs,
                  }),
                )
              }
              const exhausted = isFormatExhaustedResult(resolved)
                || (resolved.ok && isIncompatibleBiliPostPublishStream(resolved.stream))
              if (exhausted && stillOwned()) {
                biliPostPublishExcludedFormats.clear()
                biliUnstableFormat = undefined
                biliUnstableFormatFailures = 0
                biliFormatCycleOffset += BILIBILI_POST_PUBLISH_FORMAT_FALLBACK_FAILURES
                reconnectAttempt = biliFormatCycleOffset
                resolved = await this.runWithExtractionGuard(network, false, guardedNetwork =>
                  this.resolveInput(reconnectInput, platform, effectiveBiliTargetQuality, preferAdaptive, false, selection.stream.sourceRoom, guardedNetwork, reconnect ?? diagnostic, selection.direct, biliFormatCycleOffset, {
                    disableDolby: biliDisableDolby,
                    excludeFormats: biliExcludeFormats,
                    ...biliHardCeilingConstraints,
                    preferHardwareCodecs,
                    preferHighestQuality: false,
                    compactStream: options.compactStream,
                    excludeVideoCodecs: options.excludeVideoCodecs,
                  }),
                )
              }
            }
            if (biliPostPublishCompatibilityGuard && stillOwned()) {
              if (isFormatExhaustedResult(resolved) || (resolved.ok && isHardRejectedBiliPostPublishStream(resolved.stream))) {
                resolved = {
                  ok: false,
                  failure: {
                    code: 'upstream-error',
                    message: '哔哩哔哩暂未返回兼容画质的直播流',
                  },
                }
              }
            }
            // Post-publish Huya fallback: if a 4K/restricted tier exhausts all CDNs without stabilizing
            // (403 or stale-cache early EOF) or vanishes from the refreshed quality menu, or a pending
            // fallback tier exhausts all CDNs / vanishes before publishing, step down inside reconnect prepare().
            const huyaVanishedTier = !resolved.ok && resolved.failure.code === 'unsupported-url'
            const huyaExhaustedTier = !resolved.ok && resolved.failure.reason === 'huya-no-untried-cdn'
            const huyaCanStepDownPostCommit = huyaInlineFallbackAllowed
              && attemptFirst.stream.platform === 'huya'
              && (huyaExhaustedTier || huyaVanishedTier)
              && stillOwned()
              && (huyaRestrictedPostCommit || Boolean(huyaPendingFallback))
            if (huyaCanStepDownPostCommit) {
              const failingQualityId = huyaPendingFallback?.quality ?? lastResolvedStream.quality ?? targetQuality
              if (failingQualityId && failingQualityId !== 'auto') triedHuyaQualities.add(failingQualityId)
              const candidateSource = (!resolved.ok && resolved.failure.code === 'unsupported-url' && resolved.failure.availableQualities)
                ? resolved.failure.availableQualities
                : (huyaQualityCandidates ?? [])
              const compactReconnectFallback = Boolean(options.compactStream && (!quality || quality === 'auto'))
              let fallbackCandidates = orderHuyaFallbackQualities(
                candidateSource,
                triedHuyaQualities,
                false,
                false,
                options.preferHighestQuality === true,
                compactReconnectFallback,
              )
              let stepped = false
              const fromLabel = huyaPendingFallback?.fromLabel ?? qualityLabel(lastResolvedStream, targetQuality)
              const authDenied = Boolean(huyaPendingFallback?.authDenied || huyaPendingFallback?.sawAuthDenied || huyaSawMediaAuthDenied)
              while (fallbackCandidates.length > 0 && huyaBudget.remaining > 0 && stillOwned()) {
                const candidate = fallbackCandidates.shift()!
                if (triedHuyaQualities.has(candidate.id)) continue
                triedHuyaQualities.add(candidate.id)
                huyaBudget.remaining--
                const candidateResolved = await this.runWithExtractionGuard(network, false, guardedNetwork =>
                  this.resolveInput(reconnectInput, platform, candidate.id, preferAdaptive, false, selection.stream.sourceRoom, guardedNetwork, reconnect ?? diagnostic, selection.direct, 0, {
                    preferHardwareCodecs,
                    preferHighestQuality: options.preferHighestQuality,
                    compactStream: options.compactStream,
                  }),
                )
                if (!stillOwned()) break
                if (candidateResolved.ok) {
                  const nextQualityId = candidateResolved.stream.quality ?? candidate.id
                  triedHuyaQualities.add(nextQualityId)
                  huyaPendingFallback = {
                    fromLabel,
                    authDenied,
                    quality: nextQualityId,
                    triedEndpoints: new Set(),
                    sawAuthDenied: false,
                  }
                  huyaUnstableEndpoints.clear()
                  huyaUnstableFailures = 0
                  huyaSawMediaAuthDenied = false
                  resolved = candidateResolved
                  stepped = true
                  break
                }
                if (candidateResolved.failure.code === 'unsupported-url') {
                  if (candidateResolved.failure.availableQualities) {
                    fallbackCandidates = orderHuyaFallbackQualities(
                      candidateResolved.failure.availableQualities,
                      triedHuyaQualities,
                      false,
                      false,
                      options.preferHighestQuality === true,
                      compactReconnectFallback,
                    )
                  }
                  continue
                }
                resolved = candidateResolved
                break
              }
              if (!stepped && !resolved.ok && stillOwned()) {
                if (resolved.failure.reason === 'huya-no-untried-cdn') {
                  // No fallback quality remained (e.g., 4K-only room or budget spent): clear endpoint bans
                  // so future reconnects keep retrying rather than permanently self-blocking.
                  if (huyaPendingFallback) huyaPendingFallback.triedEndpoints.clear()
                  else huyaUnstableEndpoints.clear()
                } else if (resolved.failure.code === 'unsupported-url') {
                  huyaPendingFallback = undefined
                  throw new StreamFailureError({
                    stage: 'resolve',
                    code: 'source-resolve-failed',
                    message: resolved.failure.message,
                    nonRetryable: true,
                  })
                }
              }
            }
            if (resolved.ok && huyaPendingFallback) {
              const actualLabel = qualityLabel(resolved.stream, huyaPendingFallback.quality)
              const downgradeNote = huyaPendingFallback.authDenied
                ? `虎牙拒绝播放 ${huyaPendingFallback.fromLabel}，已自动切换为 ${actualLabel}。请在官网确认该画质的观看权限`
                : `虎牙 ${huyaPendingFallback.fromLabel} 暂不可用，已自动切换为 ${actualLabel}`
              if (!(resolved.stream.notes ?? []).includes(downgradeNote)) {
                resolved = {
                  ok: true,
                  stream: {
                    ...resolved.stream,
                    notes: [...(resolved.stream.notes ?? []), downgradeNote],
                  },
                }
              }
            }
            // When auto-pinned Douyu (e.g. 2K) vanishes or is rejected on reconnect,
            // fall back cleanly to base rate=0 instead of failing out of the session.
            if (canFallbackDouyuAuto && !resolved.ok && (douyuPinnedError !== undefined || resolved.failure.code !== 'not-live') && stillOwned()) {
              const fallbackResolved = await this.runWithExtractionGuard(network, false, guardedNetwork =>
                this.resolveInput(reconnectInput, platform, 'auto', false, false, selection.stream.sourceRoom, guardedNetwork, reconnect ?? diagnostic, selection.direct, attemptIndex, {
                  preferHighestQuality: false,
                  compactStream: options.compactStream,
                }),
              )
              if (fallbackResolved.ok) {
                const downgradeNote = fallbackResolved.stream.quality && fallbackResolved.stream.quality !== targetQuality
                  ? `原画质暂不可用，已切换为${qualityLabel(fallbackResolved.stream)}`
                  : undefined
                resolved = {
                  ok: true,
                  stream: downgradeNote
                    ? { ...fallbackResolved.stream, notes: [...(fallbackResolved.stream.notes ?? []), downgradeNote] }
                    : fallbackResolved.stream,
                }
              } else if (douyuPinnedError !== undefined && fallbackResolved.failure.code !== 'not-live') {
                throw douyuPinnedError
              } else {
                resolved = fallbackResolved
              }
            }
            // When auto-pinned Douyin reconnects and the previously active tier vanished,
            // fall back explicitly to 'auto' and attach a clear downgrade note rather than looping or silently drifting.
            if (detected === 'douyin' && pinnedDouyinAuto && targetQuality && targetQuality !== 'auto'
              && !resolved.ok && resolved.failure.code === 'unsupported-url' && resolved.failure.reason === 'quality-unavailable' && stillOwned()) {
              const fallbackResolved = await this.runWithExtractionGuard(network, false, guardedNetwork =>
                this.resolveInput(reconnectInput, platform, 'auto', false, false, selection.stream.sourceRoom, guardedNetwork, reconnect ?? diagnostic, selection.direct, attemptIndex, {
                  preferHighestQuality: options.preferHighestQuality,
                  compactStream: options.compactStream,
                }),
              )
              if (fallbackResolved.ok) {
                const downgradeNote = `原画质暂不可用，已切换为${qualityLabel(fallbackResolved.stream)}`
                resolved = {
                  ok: true,
                  stream: {
                    ...fallbackResolved.stream,
                    notes: [...(fallbackResolved.stream.notes ?? []), downgradeNote],
                  },
                }
              } else {
                resolved = fallbackResolved
              }
            }
            // Normal reconnect of a non-adaptive YouTube HLS stream tries the fast HLS path first,
            // but falls back once to adaptive extraction if HLS vanished while matching adaptive exists.
            // Forced BufferManager HLS-only downgrades strictly stay HLS.
            if (preferFastHlsReconnect && !resolved.ok && isYouTubeHlsFallbackEligible(resolved.failure) && stillOwned()) {
              capturedInfo = undefined
              usedAdaptiveReconnect = true
              usedFallbackTarget = reconnectCapFallback ?? youtubeReconnectFallbackQuality(targetQuality, selection.stream.quality, selection.stream.qualities)
              resolved = await this.runWithExtractionGuard(network, true, guardedNetwork =>
                this.resolveInput(reconnectInput, platform, usedFallbackTarget, false, false, selection.stream.sourceRoom, guardedNetwork, reconnect ?? diagnostic, selection.direct, attemptIndex, {
                  disableDolby: biliDisableDolby,
                  excludeFormats: biliExcludeFormats,
                  preferHardwareCodecs,
                  excludeVideoCodecs: options.excludeVideoCodecs,
                  youtubeAdaptive: true,
                  youtubeMetadata: { onInfo: info => { capturedInfo = info } },
                }),
              )
            } else if (!forcedHlsOnly && !preferFastHlsReconnect && detected === 'youtube'
              && reconnectCapFallback && !resolved.ok && isYouTubeHlsFallbackEligible(resolved.failure) && stillOwned()) {
              // On subsequent reconnects after an HLS->adaptive fallback, if the previously chosen
              // adaptive itag rotated, re-select using the preserved height/fps cap.
              capturedInfo = undefined
              usedFallbackTarget = reconnectCapFallback
              resolved = await this.runWithExtractionGuard(network, true, guardedNetwork =>
                this.resolveInput(reconnectInput, platform, reconnectCapFallback, false, false, selection.stream.sourceRoom, guardedNetwork, reconnect ?? diagnostic, selection.direct, attemptIndex, {
                  disableDolby: biliDisableDolby,
                  excludeFormats: biliExcludeFormats,
                  preferHardwareCodecs,
                  excludeVideoCodecs: options.excludeVideoCodecs,
                  youtubeAdaptive: true,
                  youtubeMetadata: { onInfo: info => { capturedInfo = info } },
                }),
              )
            }
          }
          reconnect?.finish(resolved.ok ? 'resolved' : 'failed', resolved.ok
            ? { stage: 'resolve', status: 'resolved', adaptive: Boolean(resolved.stream.adaptive) }
            : { stage: 'resolve', status: 'failed', code: diagnosticCode(resolved.failure.reason ?? resolved.failure.code) })
        } catch (error) {
          reconnect?.finish('failed', { stage: 'resolve', status: 'failed', code: errorDiagnosticCode(error) })
          throw error
        }
        initial = false
        if (!stillOwned()) throw new Error('片源操作已取消')
        if (!resolved.ok) {
          if (forcedHlsOnly && detected === 'youtube' && failedFormatIds.size > 0
            && (resolved.failure.code === 'unsupported-url' || resolved.failure.code === 'needs-manual-url')) {
            const exhausted = streamFailureForCode('youtube-fallback-exhausted')!
            throw new StreamFailureError({ ...exhausted, nonRetryable: true })
          }
          const code = reconnectFailureCode(resolved.failure)
          const detail = reconnectFailureDetail(resolved.failure)
          const deterministic = buildDeterministicRefusalFailure(code, detail)
          if (deterministic) {
            if (!attemptCommitted) {
              // Candidate-private fast-fail: bypass BufferManager's classifyNetworkFailure downgrade
              // so uncommitted starts/staged switches reject immediately with the exact refusal reason.
              notifyDeterministicRefusal?.(deterministic)
            } else {
              const active = this.activeSlots.get(role)
              if (active && active.selection === selection) active.lastDeterministicRefusal = deterministic
            }
            throw new StreamFailureError(deterministic)
          } else if (attemptCommitted) {
            const active = this.activeSlots.get(role)
            if (active && active.selection === selection) active.lastDeterministicRefusal = undefined
          }
          throw new StreamFailureError({
            stage: resolved.failure.stage ?? 'resolve',
            code,
            message: resolved.failure.message,
            ...(resolved.failure.status ? { status: resolved.failure.status } : {}),
            ...(resolved.failure.source ? { source: resolved.failure.source } : resolved.failure.status ? { source: 'page' } : {}),
            ...(detail === undefined ? {} : { detail }),
          })
        }
        if (attemptCommitted) {
          const active = this.activeSlots.get(role)
          if (active && active.selection === selection) active.lastDeterministicRefusal = undefined
        }
        const runResolvedStream = resolved.stream
        let runAuthProof: YouTubeAuthProof | undefined = reuse ? candidateAuthProof : undefined
        let runIpv4: { preferred: boolean; strict: boolean } | undefined = reuse ? candidateIpv4 : undefined
        if (!reuse && runResolvedStream.platform === 'youtube') {
          const binding = getYouTubeExtractionBinding(capturedInfo)
          runIpv4 = binding?.ipv4Preferred
            ? { preferred: true, strict: binding.ipv4Strict }
            : undefined
          runAuthProof = {
            authGeneration: reconnectAuthGenBefore,
            authKey: reconnectAuthBefore,
            authSignal: binding?.authSignal,
          }
          if (binding?.cookiesInvalidated || !(await this.verifyYouTubeAuthProof(runAuthProof, network.signal, AUTH_VERIFY_TIMEOUT_MS))) {
            rejectStaleAuth()
          }
          if (!stillOwned()) throw new Error('片源操作已取消')
          if (!forcedHlsOnly && capturedInfo !== undefined) {
            const hasReconnectAdaptiveInInfo = youtubeAdaptiveFormats(capturedInfo, 0).length > 0
            const reconnectAdaptiveExtracted = Boolean(runResolvedStream.adaptive)
              || (usedAdaptiveReconnect && (hasReconnectAdaptiveInInfo || (binding ? binding.adaptiveAttempted : true)))
            await this.storeYouTubeMetadataCacheBounded(
              role,
              runResolvedStream,
              capturedInfo,
              network,
              reconnectAuthGenBefore,
              reconnectAuthBefore,
              reconnectAdaptiveExtracted,
              stillOwned,
              cacheExtra,
            )
            if (!stillOwned()) throw new Error('片源操作已取消')
            if (!(await this.verifyYouTubeAuthProof(runAuthProof, network.signal, AUTH_VERIFY_TIMEOUT_MS))) {
              rejectStaleAuth()
            }
          }
        }
        // During Bilibili pre-first-segment codec fallback, reject both upward quality jumps AND
        // bounce-backs to previously failed codec qualities on reconnect prepare().
        if (runResolvedStream.platform === 'bilibili' && !hasPublishedSegment) {
          const actualQuality = runResolvedStream.quality
          const actualNumeric = Number(actualQuality)
          const hitFailedTier = actualQuality !== undefined && failedBiliQualities.has(actualQuality)
          const exceededCap = biliMaxQualityNumeric !== undefined
            && Number.isFinite(actualNumeric)
            && actualNumeric > biliMaxQualityNumeric
          if (hitFailedTier || exceededCap) {
            if (actualQuality) triedBiliQualities.add(actualQuality)
            throw new StreamFailureError({
              stage: 'playback-not-ready',
              code: 'media-codec-unsupported',
              message: '当前媒体编码不受支持，请切换画质或片源',
            })
          }
        }
        lastResolvedStream = runResolvedStream
        if (runResolvedStream.platform === 'youtube') {
          lastResolvedFormatId = runResolvedStream.quality
        }
        if (runResolvedStream.platform === 'bilibili') {
          biliCurrentRunFormat = runResolvedStream.inputContainer
        } else {
          biliCurrentRunFormat = undefined
        }
        if (runResolvedStream.platform === 'huya') {
          const normalizedEndpoint = normalizeHuyaEndpoint(runResolvedStream.url)
          huyaCurrentRunEndpoint = normalizedEndpoint
          if (!hasPublishedSegment) {
            triedHuyaEndpoints.add(normalizedEndpoint)
          }
        } else {
          huyaCurrentRunEndpoint = undefined
        }
        const droppedAdaptive = detected === 'youtube' && Boolean(selection.stream.adaptive) && !runResolvedStream.adaptive
        // Before first publication of a reconnect run, do not overwrite active publicStream yet:
        // defer metadata sync until BufferManager actually seals and publishes a segment from this run.
        if (!attemptCommitted) {
          selection.stream = retainAdaptiveQualities(selection.stream, runResolvedStream)
        }

        let activeRunIpv4Mode: 'ipv4-strict' | 'ipv4-auto' | 'default' | undefined = runIpv4?.preferred
          ? (runIpv4.strict ? 'ipv4-strict' : 'ipv4-auto')
          : undefined
        const applyRunIpv4Mode = (
          resolvedRoute: Awaited<ReturnType<NetworkContext['route']>>,
          mode: typeof activeRunIpv4Mode,
        ) => {
          if (mode === 'ipv4-strict') return withDirectRouteIpv4(resolvedRoute, true)
          if (mode === 'ipv4-auto') return withDirectRouteIpv4(resolvedRoute, false)
          if (mode === 'default') return withoutDirectRouteIpv4(resolvedRoute)
          return resolvedRoute
        }
        const needsDynamicRunIpv4 = runResolvedStream.platform === 'youtube' && (activeRunIpv4Mode !== undefined || Boolean(runResolvedStream.adaptive))
        const routeNetworkForRun: NetworkContext = needsDynamicRunIpv4
          ? {
              ...network,
              route: (targetUrl, routeOptions) => {
                // Snapshot activeRunIpv4Mode before awaiting network.route() so an in-flight pre-refresh
                // CDN lookup stays consistent with its verified route matcher snapshot.
                const ipv4Snapshot = activeRunIpv4Mode
                return network.route(targetUrl, routeOptions).then(resolvedRoute => applyRunIpv4Mode(resolvedRoute, ipv4Snapshot))
              },
            }
          : network
        const cacheBoundRoute = reuse && usedYoutubeCache && activeCachedEntry
          ? createCacheBoundNetwork(routeNetworkForRun, activeCachedEntry)
          : undefined
        const baseRunNetwork = cacheBoundRoute ? cacheBoundRoute.network : routeNetworkForRun
        const runAuthAbort = runResolvedStream.platform === 'youtube' ? new AbortController() : undefined
        const runNetwork: NetworkContext = runAuthAbort && (Boolean(baseRunNetwork.media) || Boolean(runResolvedStream.adaptive) || baseRunNetwork !== network)
          ? {
              ...baseRunNetwork,
              signal: baseRunNetwork.signal ? AbortSignal.any([baseRunNetwork.signal, runAuthAbort.signal]) : runAuthAbort.signal,
            }
          : baseRunNetwork

        const isRtmpRun = runResolvedStream.platform === 'direct' && isRtmpScheme(runResolvedStream.url)
        const headers = isRtmpRun
          ? undefined
          : (runResolvedStream.headers ?? (runResolvedStream.platform === 'bilibili' ? { Referer: 'https://live.bilibili.com/' } : undefined))
        const media = !isRtmpRun && !runResolvedStream.adaptive && this.deps.mediaInput
          ? await this.deps.mediaInput(runResolvedStream.url, headers, runNetwork, runResolvedStream.mediaAccess)
          : undefined
        if (!stillOwned()) {
          media?.release?.()
          throw new Error('片源操作已取消')
        }
        let audioMedia: typeof media
        if (!isRtmpRun && !runResolvedStream.adaptive && runResolvedStream.audioUrl && this.deps.mediaInput) {
          try { audioMedia = await this.deps.mediaInput(runResolvedStream.audioUrl, headers, runNetwork, runResolvedStream.mediaAccess) }
          catch (error) { media?.release?.(); throw error }
          if (!stillOwned()) {
            audioMedia?.release?.()
            media?.release?.()
            throw new Error('片源操作已取消')
          }
        }
        const route = isRtmpRun || media ? undefined : await runNetwork.route(runResolvedStream.url)
        if (!stillOwned()) {
          audioMedia?.release?.()
          media?.release?.()
          throw new Error('片源操作已取消')
        }
        // Final auth re-check right before handing signed URLs / media gateway handles to BufferManager.
        if (runResolvedStream.platform === 'youtube' && !(await this.verifyYouTubeAuthProof(runAuthProof, runNetwork.signal, AUTH_VERIFY_TIMEOUT_MS))) {
          audioMedia?.release?.()
          media?.release?.()
          rejectStaleAuth()
        }
        if (!stillOwned()) {
          audioMedia?.release?.()
          media?.release?.()
          throw new Error('片源操作已取消')
        }
        let runPublished = false
        let runAuthInvalidated = false
        let runAuthWatcherDetached = false
        const detachThisRunAuthWatcher = () => {
          if (runAuthWatcherDetached) return
          runAuthWatcherDetached = true
          this.youtubeAuthListeners.delete(onRunAuthChanged)
          runAuthProof?.authSignal?.removeEventListener('abort', onRunAuthChanged)
          if (detachRunAuthWatcher === detachThisRunAuthWatcher) detachRunAuthWatcher = undefined
        }
        const onRunAuthChanged = () => {
          if (attemptCommitted && runPublished) {
            detachThisRunAuthWatcher()
            return
          }
          runAuthInvalidated = true
          // Roll back any unpublished strategy mutations bound to the invalidated auth proof.
          if (unpublishedStrategyAuthProof && (
            unpublishedStrategyAuthProof === runAuthProof
            || !this.isYouTubeAuthProofLive(unpublishedStrategyAuthProof)
          )) {
            restorePublishedStrategy()
          }
          detachThisRunAuthWatcher()
          this.youtubeCache.delete(role)
          audioMedia?.release?.()
          media?.release?.()
          runAuthAbort?.abort()
          if (!attemptCommitted) notifyAuthChanged?.()
        }
        if (runResolvedStream.platform === 'youtube') {
          this.youtubeAuthListeners.add(onRunAuthChanged)
          runAuthProof?.authSignal?.addEventListener('abort', onRunAuthChanged, { once: true })
          detachRunAuthWatcher = detachThisRunAuthWatcher
          if (!this.isYouTubeAuthProofLive(runAuthProof)) {
            onRunAuthChanged()
            rejectStaleAuth()
          }
        }
        activeRunAuthProof = runAuthProof
        // Commit temporary HLS downgrade and fallback target bound to this run's auth proof;
        // if auth invalidates before publication (even after listener detach), restorePublishedStrategy() reverts them.
        let strategyMutated = false
        if (hlsOnly || droppedAdaptive) {
          downgradedToHls = true
          strategyMutated = true
        }
        if (!forcedHlsOnly && runResolvedStream.platform === 'youtube' && usedFallbackTarget) {
          reconnectCapFallback = usedFallbackTarget
          if (runResolvedStream.quality) reconnectTargetQuality = runResolvedStream.quality
          strategyMutated = true
        }
        if (strategyMutated && runResolvedStream.platform === 'youtube') {
          unpublishedStrategyAuthProof = runAuthProof
        }
        selection.mediaRelease?.()
        selection.mediaRelease = createOnceRelease(media?.release, audioMedia?.release, detachThisRunAuthWatcher)
        const runReadBytes = (media?.readBytes || audioMedia?.readBytes)
          ? () => (media?.readBytes?.() ?? 0) + (audioMedia?.readBytes?.() ?? 0)
          : undefined
        selection.readBytes = runReadBytes
        selection.mediaRevision = (selection.mediaRevision ?? 0) + 1
        const directNonAac = runResolvedStream.platform === 'direct' && isLikelyNonAacDirectUrl(runResolvedStream.url)
        const selectedQuality = runResolvedStream.qualities?.find(option => option.id === runResolvedStream.quality)
        const videoCodec = runResolvedStream.videoCodec ?? selectedQuality?.videoCodec
        const runFallbackHeight = !fallbackHeight
          && !forcedHlsOnly
          && effectiveLowBitrate
          && runResolvedStream.platform === 'youtube'
          && !runResolvedStream.adaptive
          && (videoCodec === 'av1' || videoCodec === 'vp9')
          ? (selectedQuality?.height ?? 1080)
          : undefined
        const toCodecHint = runResolvedStream.platform === 'youtube'
          ? (videoCodec === 'av1' || videoCodec === 'vp9' ? videoCodec : 'h264')
          : undefined
        const canPublishRun = (): boolean => {
          if (!stillOwned() || runAuthInvalidated || (runResolvedStream.platform === 'youtube' && !this.isYouTubeAuthProofLive(runAuthProof))) {
            return false
          }
          if (attemptCommitted) {
            const active = this.activeSlots.get(role)
            if (!active || active.selection !== selection) return false
          }
          return true
        }
        const applyPublishedRun = (publishedUrl: string, routeGen: string, containerRotated: boolean, lowLatency?: boolean): boolean => {
          if (!canPublishRun()) {
            return false
          }
          runPublished = true
          if (attemptCommitted) detachThisRunAuthWatcher()
          hasPublishedSegment = true
          const nextLowLatency = lowLatency !== undefined ? lowLatency : Boolean(this.deps.buffer.stateOf?.(role)?.lowLatency)
          publishedLowLatency = nextLowLatency
          if (runResolvedStream.platform === 'bilibili') {
            const pubQn = Number(runResolvedStream.quality)
            if (biliPostPublishExcludedFormats.size === 0) {
              if (Number.isFinite(pubQn) && pubQn > 0) {
                publishedBiliQualityNumeric = pubQn
                publishedBiliQualityId = runResolvedStream.quality
              }
              publishedBiliVideoCodec = runResolvedStream.videoCodec ?? 'avc'
              publishedBiliAudioCodec = runResolvedStream.audioCodec
            } else if (
              Number.isFinite(pubQn)
              && pubQn > 0
              && (publishedBiliQualityNumeric === undefined || pubQn < publishedBiliQualityNumeric)
            ) {
              // Once a lower fallback tier actually publishes, clamp the ceiling down monotonically
              // so a subsequent exhaustion reset never climbs back above the published stream.
              publishedBiliQualityNumeric = pubQn
              publishedBiliQualityId = runResolvedStream.quality
            }
          }
          triedHuyaEndpoints.clear()
          selection.stream = retainAdaptiveQualities(selection.stream, runResolvedStream)
          selection.quality = selection.stream.quality ?? selection.quality
          if (!forcedHlsOnly && runResolvedStream.platform === 'youtube' && reconnectCapFallback && selection.stream.quality) {
            reconnectTargetQuality = selection.stream.quality
          } else if (runResolvedStream.platform === 'douyin' && pinnedDouyinAuto && selection.stream.quality) {
            reconnectTargetQuality = selection.stream.quality
          } else if (runResolvedStream.platform === 'douyu' && pinnedDouyuAuto && selection.stream.quality) {
            reconnectTargetQuality = selection.stream.quality
          } else if (runResolvedStream.platform === 'huya' && selection.stream.quality) {
            reconnectTargetQuality = selection.stream.quality
            if (huyaPendingFallback && selection.stream.quality === huyaPendingFallback.quality) {
              huyaPendingFallback = undefined
            }
          }
          publishedDowngradedToHls = downgradedToHls
          publishedReconnectTargetQuality = reconnectTargetQuality
          publishedReconnectCapFallback = reconnectCapFallback
          unpublishedStrategyAuthProof = undefined
          latestPublishedUrl = publishedUrl
          latestPublishedRouteGen = routeGen
          const directOwner = this.uncommittedDirectOwners.get(role)
          if (directOwner?.generation === generation) {
            directOwner.routeGeneration = routeGen
          }
          if (!attemptCommitted) {
            return true
          }
          const active = this.activeSlots.get(role)
          if (!active || active.selection !== selection) return false
          active.lastDeterministicRefusal = undefined
          const prev = active.publicStream
          const rotated = containerRotated || prev.url !== publishedUrl
          const codecChanged = prev.videoCodec !== selection.stream.videoCodec
            || prev.audioCodec !== selection.stream.audioCodec
            || Boolean(prev.lowLatency) !== nextLowLatency
          if (rotated || codecChanged) {
            active.bufferGeneration = ++this.bufferGenerationSequence
            if (rotated) active.bufferRouteGeneration = routeGen
          }
          const runNotes = sanitizeStreamNotes(runResolvedStream.notes)
          const nextNotes = runNotes.length > 0
            ? runNotes
            : (prev.quality !== selection.stream.quality ? [] : sanitizeStreamNotes(prev.notes))
          const nextRetainSeconds = this.deps.buffer.stateOf?.(role)?.retainSeconds
            ?? prev.bufferRetainSeconds
            ?? effectiveRetainSeconds
          const nextPublic = toPublicStream(
            selection.stream,
            publishedUrl,
            active.bufferGeneration,
            nextNotes,
            active.generation,
            nextLowLatency,
            nextRetainSeconds,
          )
          const changed = rotated
            || codecChanged
            || prev.quality !== nextPublic.quality
            || prev.bufferRetainSeconds !== nextPublic.bufferRetainSeconds
            || JSON.stringify(prev.qualities) !== JSON.stringify(nextPublic.qualities)
            || JSON.stringify(prev.notes ?? []) !== JSON.stringify(nextPublic.notes ?? [])
          active.publicStream = nextPublic
          if (changed) this.scheduleMetadataSync(role, active)
          return true
        }
        const refreshAdaptive = runResolvedStream.adaptive
          ? async (refreshSignal: AbortSignal) => {
            if (!stillOwned() || refreshSignal.aborted) return undefined
            // Always run proactive refresh extraction on the raw network (not the old cache-bound wrapper)
            // so watch-URL routing under PAC works freely, then atomically rebind the route matcher to the new URLs.
            const refreshSignals = [network.signal, runAuthAbort?.signal, refreshSignal].filter((s): s is AbortSignal => Boolean(s))
            const refreshNetwork: NetworkContext = {
              ...network,
              signal: refreshSignals.length > 1 ? AbortSignal.any(refreshSignals) : refreshSignals[0],
            }
            const refreshAuthGen = this.youtubeAuthGeneration
            const refreshAuthKey = await this.youtubeAuthKeyBounded(refreshNetwork.signal, AUTH_VERIFY_TIMEOUT_MS)
            if (!stillOwned() || refreshNetwork.signal?.aborted || refreshAuthKey === null) return undefined
            let refreshInfo: unknown
            const refreshed = await this.resolveInput(
              reconnectInput, platform, runResolvedStream.quality, false, false,
              selection.stream.sourceRoom, refreshNetwork, undefined, selection.direct, 0,
              {
                preferHardwareCodecs,
                excludeVideoCodecs: options.excludeVideoCodecs,
                youtubeMetadata: { onInfo: info => { refreshInfo = info } },
              },
            ).catch(() => undefined)
            if (!refreshed?.ok || !refreshed.stream.adaptive || !stillOwned() || refreshNetwork.signal?.aborted) return undefined
            // Verify the refreshed adaptive pair will be accepted by pullAdaptive BEFORE updating any route binding.
            if (refreshed.stream.adaptive.videoContainer !== runResolvedStream.adaptive!.videoContainer
              || !isSafeAdaptiveMediaUrl(refreshed.stream.adaptive.videoUrl)
              || !isSafeAdaptiveMediaUrl(refreshed.stream.adaptive.audioUrl)) {
              return undefined
            }
            const refreshBinding = getYouTubeExtractionBinding(refreshInfo)
            const refreshProof: YouTubeAuthProof = {
              authGeneration: refreshAuthGen,
              authKey: refreshAuthKey,
              authSignal: refreshBinding?.authSignal,
            }
            if (refreshBinding?.cookiesInvalidated || !(await this.verifyYouTubeAuthProof(refreshProof, refreshNetwork.signal, AUTH_VERIFY_TIMEOUT_MS))) {
              return undefined
            }
            const nextRunIpv4Mode: typeof activeRunIpv4Mode = refreshBinding
              ? (refreshBinding.ipv4Preferred ? (refreshBinding.ipv4Strict ? 'ipv4-strict' : 'ipv4-auto') : 'default')
              : activeRunIpv4Mode
            if (cacheBoundRoute) {
              const refreshedUrls = youtubeStreamMediaUrls(refreshed.stream)
              const fixedDigest = fixedPolicyRouteDigest(network)
              const nextExtractionRouteKey = refreshBinding ? refreshBinding.extractionRouteKey : fixedDigest
              if (nextExtractionRouteKey === null) return undefined
              const refreshRouteNetwork = nextRunIpv4Mode === 'ipv4-strict'
                ? withNetworkDirectIpv4(network, true)
                : nextRunIpv4Mode === 'ipv4-auto'
                  ? withNetworkDirectIpv4(network, false)
                  : nextRunIpv4Mode === 'default'
                    ? withoutNetworkDirectIpv4(network)
                    : network
              const nextRouteMap = await this.awaitWithDeadline(
                resolveCandidateRouteMap(refreshRouteNetwork, refreshedUrls),
                AUTH_VERIFY_TIMEOUT_MS,
                refreshNetwork.signal,
              ).catch(() => null)
              if (!nextRouteMap || !stillOwned() || refreshNetwork.signal?.aborted) return undefined
              if (!refreshBinding && [...nextRouteMap.values()].some(digest => digest !== nextExtractionRouteKey)) {
                return undefined
              }
              if (!(await this.verifyYouTubeAuthProof(refreshProof, refreshNetwork.signal, AUTH_VERIFY_TIMEOUT_MS))) {
                return undefined
              }
              if (!stillOwned() || refreshNetwork.signal?.aborted) return undefined
              activeRunIpv4Mode = nextRunIpv4Mode
              cacheBoundRoute.updateBinding({
                fixedRoute: fixedDigest !== null && !refreshBinding,
                extractionRouteKey: nextExtractionRouteKey,
                candidateRouteKeys: nextRouteMap,
              })
            } else {
              activeRunIpv4Mode = nextRunIpv4Mode
            }
            if (!stillOwned() || refreshNetwork.signal?.aborted) return undefined
            return refreshed.stream.adaptive
          }
          : undefined
        if (isRtmpRun) {
          const currentRtmpUrl = rtmpTargetUrl ?? runResolvedStream.url
          const parsedRtmp = parseRtmpUrl(currentRtmpUrl)
          if (!parsedRtmp.ok) {
            throw new StreamFailureError({
              stage: 'resolve',
              code: parsedRtmp.reason === 'bad-scheme' ? 'bad-scheme' : 'invalid-url',
              message: parsedRtmp.message,
              nonRetryable: true,
            })
          }
          const access = rtmpAccess
            ? (rtmpRedirected ? mediaChild(rtmpAccess) : rtmpAccess)
            : mediaEntry(parsedRtmp.url.href)
          const redirectState = rtmpRedirectState ?? createRtmpRedirectState(parsedRtmp.url)
          return {
            url: parsedRtmp.url.href,
            rtmp: {
              url: parsedRtmp.url.href,
              mediaAccess: access,
              redirectState,
              onRedirect: nextUrl => {
                const parsed = parseRtmpUrl(nextUrl)
                if (parsed.ok) {
                  rtmpTargetUrl = parsed.url.href
                  rtmpRedirected = true
                }
              },
            },
            fmp4: true,
            ...(options.compactStream && isExtraStreamId(role) ? { lowLatency: false } : {}),
            aacAdtsToAsc: false,
            network: runNetwork,
            proxyUrl: '',
            canPublishRun,
            onRunPublished: ({ url: publishedUrl, generation: routeGen, containerRotated, lowLatency }) =>
              applyPublishedRun(publishedUrl, routeGen, containerRotated, lowLatency),
            onUrlRotated: (rotatedUrl, routeGen) => {
              const active = this.activeSlots.get(role)
              if (active && active.selection === selection && active.publicStream.url === rotatedUrl) return
              applyPublishedRun(rotatedUrl, routeGen, true)
            },
            onStateChange: (state) => {
              const active = this.activeSlots.get(role)
              if (!active || active.selection !== selection) return
              if (state.state === 'failed' || state.state === 'stopped') active.healthy = false
              else active.healthy = true
            },
          }
        }
        return {
          url: media?.url ?? runResolvedStream.url,
          ...(runResolvedStream.audioUrl ? { audioUrl: audioMedia?.url ?? runResolvedStream.audioUrl } : {}),
          gatewayHls: Boolean(media && runResolvedStream.kind === 'hls'),
          ...(runResolvedStream.kind === 'hls' ? { hlsInput: true } : {}),
          network: runNetwork,
          proxyUrl: media?.proxyUrl ?? route?.proxyUrl ?? '',
          readFailure: (media?.readFailure || audioMedia?.readFailure) ? () => media?.readFailure?.() ?? audioMedia?.readFailure?.() : undefined,
          ...(runReadBytes ? { readBytes: runReadBytes } : {}),
          ...(runResolvedStream.platform === 'twitch' && media?.readCommercialBreak ? { readCommercialBreak: media.readCommercialBreak } : {}),
          headers: media ? undefined : runResolvedStream.headers
            ?? (!media && runResolvedStream.platform === 'bilibili' ? { Referer: 'https://live.bilibili.com/' } : undefined),
          ...(runResolvedStream.platform === 'direct' || runResolvedStream.platform === 'twitch' || runResolvedStream.audioUrl ? { fmp4: true } : {}),
          ...((options.compactStream && isExtraStreamId(role))
            || (runResolvedStream.platform === 'bilibili' && (attemptCommitted || hasPublishedSegment) && publishedLowLatency === false)
            ? { lowLatency: false }
            : {}),
          ...(directNonAac ? { aacAdtsToAsc: false } : {}),
          ...(runResolvedStream.adaptive ? { adaptive: runResolvedStream.adaptive, refreshAdaptive } : {}),
          ...(videoCodec ? { videoCodec } : {}),
          ...(runResolvedStream.audioCodec ? { audioCodec: runResolvedStream.audioCodec } : {}),
          ...(runResolvedStream.inputContainer ? { inputContainer: runResolvedStream.inputContainer } : {}),
          ...(runResolvedStream.platform === 'youtube' ? { youtubeCodecFallback: true } : {}),
          ...(runResolvedStream.platform === 'huya'
            ? {
                preSegmentAuthLimit: Math.min(Math.max(1, runResolvedStream.cdnLineCount ?? 1), MAX_HUYA_PRE_SEGMENT_CDNS),
                ...(isHuyaRestrictedStream(runResolvedStream, reconnectTargetQuality)
                  && !huyaPendingFallback
                  && huyaBudget.remaining > 0
                  && orderHuyaFallbackQualities(
                    runResolvedStream.qualities ?? [],
                    new Set([...triedHuyaQualities, ...(runResolvedStream.quality ? [runResolvedStream.quality] : [])]),
                    false,
                    false,
                    options.preferHighestQuality === true,
                  ).length > 0
                  ? { allowPostPublishQualityFallback: true }
                  : {}),
              }
            : {}),
          canPublishRun,
          onRunPublished: ({ url: publishedUrl, generation: routeGen, containerRotated, lowLatency }) =>
            applyPublishedRun(publishedUrl, routeGen, containerRotated, lowLatency),
          onUrlRotated: (rotatedUrl, routeGen) => {
            const active = this.activeSlots.get(role)
            if (active && active.selection === selection && active.publicStream.url === rotatedUrl) return
            applyPublishedRun(rotatedUrl, routeGen, true)
          },
          onStateChange: (state) => {
            const active = this.activeSlots.get(role)
            if (!active || active.selection !== selection) return
            if (state.state === 'failed' || state.state === 'stopped') active.healthy = false
            else active.healthy = true
          },
          qualityHeight: selectedQuality?.height,
          ...(runFallbackHeight ? { fallbackHeight: runFallbackHeight } : {}),
          ...(fallbackHeight ? { fallbackFromHeight: fallbackHeight } : {}),
          ...(toCodecHint ? { toCodecHint } : {}),
        }
      }

      const minBufferSeconds = startupBufferSeconds(attemptFirst.stream.platform, attemptFirst.stream.adaptive?.height, network)
      const currentLive = this.activeSlots.get(role)
      const useStaged = Boolean(preserveActive && currentLive && this.isActiveSlotHealthy(role, currentLive) && this.deps.buffer.stage)
      let staged: StagedBuffer | undefined
      let startAbandoned = false
      const readiness = useStaged
        ? this.createStateWait(role, generation, Boolean(attemptFirst.stream.adaptive), network.media?.startupTimeoutMs, minBufferSeconds, false)
        : this.createStateWait(role, generation, Boolean(attemptFirst.stream.adaptive), network.media?.startupTimeoutMs, minBufferSeconds, true, previousSlot?.bufferRouteGeneration)
      const verifyAbort = new AbortController()
      const verifySignal = network.signal ? AbortSignal.any([network.signal, verifyAbort.signal]) : verifyAbort.signal
      notifyDeterministicRefusal = readiness.failDeterministic
      notifyAuthChanged = readiness.failAuthChanged
      pending.cancelWait = () => {
        verifyAbort.abort()
        readiness.cancel()
      }
      diagnostic?.record({ stage: 'buffer', status: 'started', adaptive: Boolean(attemptFirst.stream.adaptive) })

      try {
        let localUrl: string
        let routeGen: string | undefined
        const readinessExit = readiness.promise.then(
          value => value === undefined ? Promise.reject(new Error('片源操作已被替换')) : new Promise<never>(() => {}),
        )
        void readinessExit.catch(() => {})
        if (useStaged) {
          const preallocatedStageGen = randomUUID()
          let stageAbandoned = false
          readiness.activate()
          const stagePromise = this.deps.buffer.stage!(role, prepare, readiness.onState, {
            generation: preallocatedStageGen,
            ...(effectiveRetainSeconds !== undefined ? { retainSeconds: effectiveRetainSeconds } : {}),
          })
          void stagePromise.then(
            lateStaged => {
              if (stageAbandoned || !attemptActive || generation !== this.latestGenerations.get(role) || this.disposed) {
                void lateStaged.discard().catch(() => {})
              }
            },
            () => {},
          )
          try {
            staged = await Promise.race([stagePromise, readinessExit])
          } catch (error) {
            stageAbandoned = true
            if (this.deps.buffer.stopGeneration) {
              void this.deps.buffer.stopGeneration(role, preallocatedStageGen).catch(() => {})
            }
            throw error
          }
          pending.discard = async () => { await staged?.discard() }
          if (generation !== this.latestGenerations.get(role) || this.disposed) {
            attemptActive = false
            await staged.discard()
            return cancelled()
          }
          await readiness.promise
          if (generation !== this.latestGenerations.get(role) || this.disposed) {
            attemptActive = false
            await staged.discard()
            return cancelled()
          }
          // Re-verify YouTube auth immediately before committing the staged buffer so a logout or
          // cookie import while buffering never promotes stale-account media over healthy stream A.
          if (detected === 'youtube' && !(await this.verifyYouTubeAuthProof(activeRunAuthProof, verifySignal, AUTH_VERIFY_TIMEOUT_MS))) {
            throw new AuthChangedError()
          }
          if (generation !== this.latestGenerations.get(role) || this.disposed) {
            attemptActive = false
            await staged.discard()
            return cancelled()
          }
          if (detected === 'youtube' && !this.isYouTubeAuthProofLive(activeRunAuthProof)) {
            throw new AuthChangedError()
          }
          // Strictly synchronous atomic handoff: zero await points between verifying generation/auth,
          // committing staged buffer (retiring previous A), releasing old activeSlot, and installing B.
          const committed = staged.commit()
          localUrl = committed.url
          routeGen = committed.generation ?? extractBufferRouteGeneration(committed.url)
          // Re-check after commit() in case a synchronous snapshot observer re-entrantly invoked stop()
          // or started a newer operation while commit() notified listeners.
          if (generation !== this.latestGenerations.get(role) || this.disposed) {
            attemptActive = false
            selection.mediaRelease?.()
            await this.stopOwnedBuffer(role, generation, routeGen, false)
            return cancelled()
          }
          this.releaseActiveSlot(role)
          attemptCommitted = true
          if (hasPublishedSegment) {
            detachRunAuthWatcher?.()
            detachRunAuthWatcher = undefined
          }
        } else {
          // Pre-allocate the route generation synchronously BEFORE `buffer.start()` so a concurrent
          // `stop()` during `mkdir` already holds the exact handle and can never leave an orphan.
          const preallocatedRouteGen = randomUUID()
          this.releaseActiveSlot(role)
          this.uncommittedDirectOwners.set(role, { generation, routeGeneration: preallocatedRouteGen })
          this.directBufferStartedGeneration.set(role, generation)
          pending.discard = () => this.stopUncommittedDirect(role, generation)
          readiness.activate()
          const startPromise = this.deps.buffer.start(role, prepare, {
            generation: preallocatedRouteGen,
            ...(effectiveRetainSeconds !== undefined ? { retainSeconds: effectiveRetainSeconds } : {}),
          })
          void startPromise.then(
            lateStarted => {
              if (startAbandoned || !attemptActive || generation !== this.latestGenerations.get(role) || this.disposed) {
                const lateRouteGen = lateStarted.generation ?? extractBufferRouteGeneration(lateStarted.url) ?? preallocatedRouteGen
                if (this.deps.buffer.stopGeneration) {
                  void this.deps.buffer.stopGeneration(role, lateRouteGen).catch(() => {})
                } else {
                  void this.stopOwnedBuffer(role, generation, lateRouteGen, true).catch(() => {})
                }
              }
            },
            () => {},
          )
          let started: { url: string; generation?: string }
          try {
            started = await Promise.race([startPromise, readinessExit])
          } catch (error) {
            startAbandoned = true
            // Detach ownership immediately and schedule targeted generation cleanup in the background
            // without awaiting BufferManager's serialized role transition queue or calling global stop(role).
            if (this.uncommittedDirectOwners.get(role)?.generation === generation) this.uncommittedDirectOwners.delete(role)
            if (this.directBufferStartedGeneration.get(role) === generation) this.directBufferStartedGeneration.delete(role)
            if (this.deps.buffer.stopGeneration) {
              void this.deps.buffer.stopGeneration(role, preallocatedRouteGen).catch(() => {})
            }
            throw error
          }
          const startedRouteGen = started.generation ?? extractBufferRouteGeneration(started.url) ?? preallocatedRouteGen
          const directOwner = this.uncommittedDirectOwners.get(role)
          if (directOwner?.generation === generation) directOwner.routeGeneration = startedRouteGen
          if (generation !== this.latestGenerations.get(role) || this.disposed) {
            attemptActive = false
            selection.mediaRelease?.()
            await this.stopUncommittedDirect(role, generation)
            return cancelled()
          }
          const readyState = await readiness.promise
          if (generation !== this.latestGenerations.get(role) || this.disposed) {
            attemptActive = false
            selection.mediaRelease?.()
            await this.stopUncommittedDirect(role, generation)
            return cancelled()
          }
          if (detected === 'youtube' && !(await this.verifyYouTubeAuthProof(activeRunAuthProof, verifySignal, AUTH_VERIFY_TIMEOUT_MS))) {
            throw new AuthChangedError()
          }
          if (generation !== this.latestGenerations.get(role) || this.disposed) {
            attemptActive = false
            selection.mediaRelease?.()
            await this.stopUncommittedDirect(role, generation)
            return cancelled()
          }
          if (detected === 'youtube' && !this.isYouTubeAuthProofLive(activeRunAuthProof)) {
            throw new AuthChangedError()
          }
          const liveState = this.deps.buffer.stateOf?.(role)
          // Always pick the latest published URL/generation in case a cross-container reconnect
          // rotated the buffer during the initial startup cushion wait.
          localUrl = latestPublishedUrl
            ?? readyState?.url
            ?? (liveState && liveState.state !== 'stopped' ? liveState.url : undefined)
            ?? started.url
          routeGen = latestPublishedRouteGen
            ?? readyState?.generation
            ?? extractBufferRouteGeneration(localUrl)
            ?? startedRouteGen
          if (this.uncommittedDirectOwners.get(role)?.generation === generation) this.uncommittedDirectOwners.delete(role)
          if (this.directBufferStartedGeneration.get(role) === generation) this.directBufferStartedGeneration.delete(role)
          attemptCommitted = true
          if (hasPublishedSegment) {
            detachRunAuthWatcher?.()
            detachRunAuthWatcher = undefined
          }
        }

        const notes = [...selection.stream.notes ?? []]
        if (attemptFirst.stream.platform === 'huya' && deniedHuyaLabel) {
          notes.push(deniedHuyaReason === 'unavailable'
            ? `虎牙 ${deniedHuyaLabel} 暂不可用，已自动切换为 ${qualityLabel(selection.stream)}`
            : `虎牙拒绝播放 ${deniedHuyaLabel}，已自动切换为 ${qualityLabel(selection.stream)}。请在官网确认该画质的观看权限`)
        } else if (attemptFirst.stream.platform === 'bilibili' && biliCodecNoticeLabel) {
          notes.push(`哔哩哔哩 ${biliCodecNoticeLabel} 音频或编码不兼容，已自动切换为 ${qualityLabel(selection.stream)}`)
        }
        selection.quality = selection.stream.quality ?? attemptQuality
        selection.stream = { ...selection.stream, notes }
        const bufferGeneration = ++this.bufferGenerationSequence
        const liveBufferState = this.deps.buffer.stateOf?.(role)
        const liveLowLatency = Boolean(liveBufferState?.lowLatency)
        const liveRetainSeconds = liveBufferState?.retainSeconds ?? effectiveRetainSeconds
        if (publishedLowLatency === undefined) publishedLowLatency = liveLowLatency
        if (selection.stream.platform === 'bilibili' && publishedBiliVideoCodec === undefined) {
          const pubQn = Number(selection.stream.quality)
          if (Number.isFinite(pubQn) && pubQn > 0) {
            publishedBiliQualityNumeric = pubQn
            publishedBiliQualityId = selection.stream.quality
          }
          publishedBiliVideoCodec = selection.stream.videoCodec ?? 'avc'
          publishedBiliAudioCodec = selection.stream.audioCodec
        }
        const publicSelection = toPublicStream(selection.stream, localUrl, bufferGeneration, notes, generation, liveLowLatency, liveRetainSeconds)
        this.activeSlots.set(role, {
          generation,
          bufferGeneration,
          bufferRouteGeneration: routeGen,
          selection,
          publicStream: publicSelection,
          request: attemptController,
          healthy: true,
        })
        releasePendingOnly()
        return { ok: true, stream: structuredClone(publicSelection) }
      } catch (error) {
        attemptActive = false
        detachRunAuthWatcher?.()
        detachRunAuthWatcher = undefined
        verifyAbort.abort()
        readiness.cancel()
        selection.mediaRelease?.()
        if (staged) {
          await staged.discard()
          staged = undefined
        }
        const canStopDirectSync = !useStaged && !startAbandoned
        // Preserve structured locator errors without passing subprocess diagnostics.
        if (error instanceof Error && 'tool' in error && 'code' in error) {
          await this.cleanupFailedAttempt(role, generation, pending, canStopDirectSync)
          throw error
        }
        if (generation !== this.latestGenerations.get(role) || this.disposed) {
          await this.cleanupSupersededAttempt(role, generation, pending)
          return cancelled()
        }
        if (error instanceof AuthChangedError) {
          this.youtubeCache.delete(role)
          await this.cleanupFailedAttempt(role, generation, pending, canStopDirectSync)
          if (!options.authRetried && generation === this.latestGenerations.get(role) && !this.disposed) {
            return this.resolveAttempt(input, platform, role, quality, preferAdaptive, direct, confirmedRoom, diagnostic, {
              ...options,
              reuseYoutubeCache: false,
              authRetried: true,
            })
          }
          return cancelled()
        }
        if (usedYoutubeCache) {
          // Cached URLs can be rejected after an external proxy switch (e.g. IP-bound 403).
          // Evict the cache and transparently retry with a fresh yt-dlp extraction.
          this.youtubeCache.delete(role)
          await this.cleanupFailedAttempt(role, generation, pending, canStopDirectSync)
          if (generation === this.latestGenerations.get(role) && !this.disposed) {
            return this.resolveAttempt(input, platform, role, quality, preferAdaptive, direct, confirmedRoom, diagnostic, {
              ...options,
              reuseYoutubeCache: false,
            })
          }
          return cancelled()
        }
        const deterministicRefusal = deterministicRefusalResult(error)
        if (deterministicRefusal) {
          await this.cleanupFailedAttempt(role, generation, pending, canStopDirectSync)
          return deterministicRefusal
        }
        const failure = classifyNetworkFailure(error, 'playback-not-ready')

        // Huya pre-first-segment media 401/403 (any tier) or all-CDN exhaustion on 4K/VIP tiers
        // backed by at least one server-EOF/auth failure (never pure local DNS/transport outages):
        // downgrade to next non-4K/VIP candidate.
        const huyaAuthDenied = isMediaAuthDeniedFailure(failure)
        const huyaRestrictedExhausted = failure.code === 'huya-no-untried-cdn'
          && isHuyaRestrictedStream(lastResolvedStream, attemptQuality)
          && huyaUnstableFailures > 0
        const canFallbackHuya = options.allowHuyaAuthFallback !== false
          && attemptFirst.stream.platform === 'huya'
          && (huyaAuthDenied || huyaRestrictedExhausted)
          && huyaBudget.remaining > 0
        if (canFallbackHuya) {
          if (lastResolvedStream.quality !== undefined) triedHuyaQualities.add(lastResolvedStream.quality)
          if (attemptQuality && attemptQuality !== 'auto') triedHuyaQualities.add(attemptQuality)
          const latestQualities = lastResolvedStream.qualities ?? attemptFirst.stream.qualities ?? []
          const compactAutoFallback = Boolean(options.compactStream && (!quality || quality === 'auto'))
          let nextCandidates = orderHuyaFallbackQualities(
            latestQualities,
            triedHuyaQualities,
            false,
            false,
            options.preferHighestQuality === true,
            compactAutoFallback,
          )
          if (nextCandidates.length > 0) {
            deniedHuyaLabel ??= qualityLabel(lastResolvedStream, attemptQuality)
            deniedHuyaReason = huyaAuthDenied ? 'auth' : (deniedHuyaReason ?? 'unavailable')
            if (!useStaged) await this.stopUncommittedDirect(role, generation)
            if (generation !== this.latestGenerations.get(role) || this.disposed) return cancelled()
            let nextResolved: Extract<ResolveResult, { ok: true }> | undefined
            let nextQualityId: string | undefined
            let abortResult: ResolveResult | undefined
            while (nextCandidates.length > 0 && huyaBudget.remaining > 0) {
              const candidate = nextCandidates.shift()!
              if (triedHuyaQualities.has(candidate.id)) continue
              triedHuyaQualities.add(candidate.id)
              huyaBudget.remaining--
              let resolvedCandidate: ResolveResult
              try {
                resolvedCandidate = await this.resolveInput(
                  input, platform, candidate.id, preferAdaptive, false,
                  lastResolvedStream.sourceRoom ?? confirmedRoom, network, diagnostic, direct,
                )
              } catch (resolveError) {
                if (generation !== this.latestGenerations.get(role) || this.disposed) return cancelled()
                if (resolveError instanceof ProxyError && resolveError.reason !== 'dns-failed') {
                  await this.cleanupFailedAttempt(role, generation, pending, !useStaged)
                  throw resolveError
                }
                abortResult = failedResult(tagPageFailure(classifyNetworkFailure(resolveError, 'resolve')))
                break
              }
              if (generation !== this.latestGenerations.get(role) || this.disposed) return cancelled()
              if (resolvedCandidate.ok) {
                if (resolvedCandidate.stream.quality !== undefined) triedHuyaQualities.add(resolvedCandidate.stream.quality)
                nextResolved = resolvedCandidate
                nextQualityId = candidate.id
                break
              }
              if (resolvedCandidate.failure.code === 'unsupported-url') {
                // Prune all disappeared tiers in one shot from the refreshed room menu.
                if (resolvedCandidate.failure.availableQualities) {
                  nextCandidates = orderHuyaFallbackQualities(
                    resolvedCandidate.failure.availableQualities,
                    triedHuyaQualities,
                    false,
                    false,
                    options.preferHighestQuality === true,
                    compactAutoFallback,
                  )
                }
                continue
              }
              abortResult = {
                ...resolvedCandidate,
                failure: {
                  ...resolvedCandidate.failure,
                  stage: resolvedCandidate.failure.stage ?? 'resolve',
                  reason: resolvedCandidate.failure.reason ?? resolvedCandidate.failure.code,
                  ...(resolvedCandidate.failure.status ? { source: resolvedCandidate.failure.source ?? 'page' } : {}),
                },
              }
              break
            }
            if (nextResolved && nextQualityId !== undefined) {
              currentFirst = nextResolved
              currentQuality = nextQualityId
              continue
            }
            if (abortResult) {
              await this.cleanupFailedAttempt(role, generation, pending, !useStaged)
              return abortResult
            }
          }
        }

        // Bilibili pre-first-segment codec/remux incompatibility (e.g. Dolby E-AC-3 FLV):
        // retry the same quality without Dolby / alternate container first, then lower quality on initial load,
        // all strictly bounded by a single shared parse-attempt budget.
        const canFallbackBili = options.allowBilibiliCodecFallback !== false
          && attemptFirst.stream.platform === 'bilibili'
          && isCodecRemuxFailure(failure)
          && biliBudget.remaining > 0
        if (canFallbackBili) {
          if (!useStaged) await this.stopUncommittedDirect(role, generation)
          if (generation !== this.latestGenerations.get(role) || this.disposed) return cancelled()
          const failedNum = Number(lastResolvedStream.quality ?? attemptQuality)
          if (Number.isFinite(failedNum) && failedNum > 0) {
            biliMaxQualityNumeric = biliMaxQualityNumeric === undefined ? failedNum : Math.min(biliMaxQualityNumeric, failedNum)
          }
          const nextStep = await this.nextBilibiliCodecCandidate(
            role, generation, input, platform, attemptQuality, lastResolvedStream, preferAdaptive, confirmedRoom, network, diagnostic, direct,
            biliDisableDolby, biliExcludeFormats, triedBiliQualities, biliBudget, !preserveActive, biliMaxQualityNumeric,
          )
          if (generation !== this.latestGenerations.get(role) || this.disposed) return cancelled()
          if (nextStep.kind === 'abort') {
            await this.cleanupFailedAttempt(role, generation, pending, !useStaged)
            return nextStep.result
          }
          if (nextStep.kind === 'candidate') {
            biliDisableDolby = nextStep.disableDolby
            if (nextStep.resetExcludedFormats) biliExcludeFormats.clear()
            if (nextStep.excludeFormat) biliExcludeFormats.add(nextStep.excludeFormat)
            if (nextStep.downgradedFromLabel) {
              biliCodecNoticeLabel ??= nextStep.downgradedFromLabel
              if (lastResolvedStream.quality) failedBiliQualities.add(lastResolvedStream.quality)
              if (attemptQuality && attemptQuality !== 'auto') failedBiliQualities.add(attemptQuality)
              const nextNum = Number(nextStep.resolved.stream.quality ?? nextStep.quality)
              if (Number.isFinite(nextNum) && nextNum > 0) {
                biliMaxQualityNumeric = biliMaxQualityNumeric === undefined ? nextNum : Math.min(biliMaxQualityNumeric, nextNum)
              }
            }
            currentFirst = nextStep.resolved
            currentQuality = nextStep.quality
            continue
          }
        }

        await this.cleanupFailedAttempt(role, generation, pending, canStopDirectSync)
        return failedResult(failure)
      } finally {
        readiness.cancel()
      }
    }
  }

  private async nextBilibiliCodecCandidate(
    role: StreamId,
    generation: number,
    input: string,
    platform: PlatformKind | undefined,
    attemptQuality: string | undefined,
    failedStream: ResolvedStream,
    preferAdaptive: boolean,
    confirmedRoom: string | undefined,
    network: NetworkContext,
    diagnostic: DiagnosticAttemptSink | undefined,
    direct: DirectStreamOptions | undefined,
    disableDolby: boolean,
    excludeFormats: Set<'fmp4' | 'ts' | 'flv'>,
    triedQualities: Set<string>,
    budget: FallbackBudget,
    allowLowerTier: boolean,
    maxQualityNumeric?: number,
  ): Promise<
    | { kind: 'none' }
    | { kind: 'abort'; result: ResolveResult }
    | {
      kind: 'candidate'
      resolved: Extract<ResolveResult, { ok: true }>
      quality: string | undefined
      disableDolby: boolean
      excludeFormat?: 'fmp4' | 'ts' | 'flv'
      resetExcludedFormats?: boolean
      downgradedFromLabel?: string
    }
  > {
    const isSuperseded = () => generation !== this.latestGenerations.get(role) || this.disposed
    const resolveBounded = async (
      targetQuality: string | undefined,
      extra: { disableDolby?: boolean; excludeFormats?: ReadonlySet<'fmp4' | 'ts' | 'flv'> },
    ): Promise<{ outcome: 'ok'; resolved: Extract<ResolveResult, { ok: true }> } | { outcome: 'skip' } | { outcome: 'abort'; result?: ResolveResult }> => {
      if (budget.remaining <= 0 || isSuperseded()) return { outcome: 'abort' }
      budget.remaining--
      let retried: ResolveResult
      try {
        retried = await this.resolveInput(
          input, platform, targetQuality, preferAdaptive, false,
          failedStream.sourceRoom ?? confirmedRoom, network, diagnostic, direct, 0, extra,
        )
      } catch (error) {
        if (isSuperseded()) return { outcome: 'abort' }
        if (error instanceof ProxyError && error.reason !== 'dns-failed') throw error
        return { outcome: 'abort', result: failedResult(tagPageFailure(classifyNetworkFailure(error, 'resolve'))) }
      }
      if (isSuperseded()) return { outcome: 'abort' }
      if (retried.ok) return { outcome: 'ok', resolved: retried }
      // Non-codec / page / auth / risk-control failures abort immediately rather than burning remaining tiers.
      if (retried.failure.code !== 'unsupported-url' && retried.failure.code !== 'needs-manual-url') {
        return {
          outcome: 'abort',
          result: {
            ...retried,
            failure: {
              ...retried.failure,
              stage: retried.failure.stage ?? 'resolve',
              reason: retried.failure.reason ?? retried.failure.code,
              ...(retried.failure.status ? { source: retried.failure.source ?? 'page' } : {}),
            },
          },
        }
      }
      return { outcome: 'skip' }
    }

    const requested = attemptQuality ?? failedStream.quality
    const sameTierQuality = (attemptQuality && attemptQuality !== 'auto') ? attemptQuality : failedStream.quality
    const rawFailedNumeric = Number(failedStream.quality ?? attemptQuality)
    const failedNumeric = Number.isFinite(rawFailedNumeric) && rawFailedNumeric > 0
      ? (maxQualityNumeric !== undefined ? Math.min(rawFailedNumeric, maxQualityNumeric) : rawFailedNumeric)
      : (maxQualityNumeric ?? Number.NaN)
    const hasBound = Number.isFinite(failedNumeric) && failedNumeric > 0
    const isUpwardJump = (resolvedStream: ResolvedStream): boolean => {
      if (!hasBound) return false
      const actualNumeric = Number(resolvedStream.quality)
      return Number.isFinite(actualNumeric) && actualNumeric > failedNumeric
    }
    const wasDolby = !disableDolby && (failedStream.audioCodec === 'eac3' || requested === '30000' || requested === '401')
    // 1. Retry the same quality without dolby=5 (prefers compatible AAC rendition on the same tier).
    if (wasDolby && budget.remaining > 0) {
      const step = await resolveBounded(sameTierQuality, { disableDolby: true, excludeFormats })
      if (step.outcome === 'abort') return step.result ? { kind: 'abort', result: step.result } : { kind: 'none' }
      if (step.outcome === 'ok' && step.resolved.stream.url !== failedStream.url && !isUpwardJump(step.resolved.stream)) {
        return { kind: 'candidate', resolved: step.resolved, quality: sameTierQuality, disableDolby: true }
      }
    }
    // 2. Retry the same quality excluding the failing container format (e.g. skip FLV and pick fMP4/TS).
    if (failedStream.inputContainer && !excludeFormats.has(failedStream.inputContainer) && budget.remaining > 0) {
      const nextExcluded = new Set(excludeFormats)
      nextExcluded.add(failedStream.inputContainer)
      const step = await resolveBounded(sameTierQuality, { disableDolby: true, excludeFormats: nextExcluded })
      if (step.outcome === 'abort') return step.result ? { kind: 'abort', result: step.result } : { kind: 'none' }
      if (step.outcome === 'ok' && !isUpwardJump(step.resolved.stream)) {
        return { kind: 'candidate', resolved: step.resolved, quality: sameTierQuality, disableDolby: true, excludeFormat: failedStream.inputContainer }
      }
    }
    // 3. On initial load, step down strictly to non-upward, more-compatible (AVC/AAC) lower tiers.
    if (allowLowerTier && budget.remaining > 0) {
      if (failedStream.quality) triedQualities.add(failedStream.quality)
      if (attemptQuality && attemptQuality !== 'auto') triedQualities.add(attemptQuality)
      const lowerCandidates = (failedStream.qualities ?? [])
        .filter(option => {
          if (triedQualities.has(option.id) || option.requiresLogin || option.audioCodec === 'eac3') return false
          if (!hasBound) return true
          const optionNumeric = Number(option.id)
          return Number.isFinite(optionNumeric) && optionNumeric <= failedNumeric
        })
        .sort((a, b) => Number(a.videoCodec === 'hevc') - Number(b.videoCodec === 'hevc')
          || Number(Boolean(a.hdr)) - Number(Boolean(b.hdr))
          || Number(b.id) - Number(a.id))
      for (const candidate of lowerCandidates) {
        if (budget.remaining <= 0 || isSuperseded()) break
        triedQualities.add(candidate.id)
        const step = await resolveBounded(candidate.id, { disableDolby: true })
        if (step.outcome === 'abort') return step.result ? { kind: 'abort', result: step.result } : { kind: 'none' }
        if (step.outcome === 'ok') {
          if (isUpwardJump(step.resolved.stream)) {
            if (step.resolved.stream.quality) triedQualities.add(step.resolved.stream.quality)
            continue
          }
          return {
            kind: 'candidate',
            resolved: step.resolved,
            quality: candidate.id,
            disableDolby: true,
            resetExcludedFormats: true,
            downgradedFromLabel: qualityLabel(failedStream, attemptQuality),
          }
        }
      }
    }
    return { kind: 'none' }
  }

  private cancelPending(role: StreamId, pending: PendingAttempt): void {
    if (this.pendingAttempts.get(role) === pending) this.pendingAttempts.delete(role)
    pending.cancelWait?.()
    pending.request?.abort()
    void pending.discard?.().catch(() => {})
  }

  private isActiveSlotHealthy(role: StreamId, slot: ActiveSlot): boolean {
    if (this.activeSlots.get(role) !== slot || !slot.healthy) return false
    const live = this.deps.buffer.stateOf?.(role)
    if (live) {
      if (live.state === 'failed' || live.state === 'stopped') {
        slot.healthy = false
        return false
      }
      if (slot.bufferRouteGeneration && live.generation && live.generation !== slot.bufferRouteGeneration) {
        return false
      }
    }
    return true
  }

  private async stopOwnedBuffer(
    role: StreamId,
    generation: number,
    routeGeneration: string | undefined,
    allowGlobalWhenLatest: boolean,
  ): Promise<void> {
    if (routeGeneration && this.deps.buffer.stopGeneration) {
      await this.deps.buffer.stopGeneration(role, routeGeneration)
      return
    }
    const stillOnlyDirectOwner = this.directBufferStartedGeneration.get(role) === generation
    if (allowGlobalWhenLatest
      && !this.activeSlots.has(role)
      && (generation === this.latestGenerations.get(role) || stillOnlyDirectOwner)) {
      if (stillOnlyDirectOwner) this.directBufferStartedGeneration.delete(role)
      await this.deps.buffer.stop(role)
    }
  }

  private async stopUncommittedDirect(role: StreamId, generation: number): Promise<void> {
    const owner = this.uncommittedDirectOwners.get(role)
    if (!owner || owner.generation !== generation) return
    this.uncommittedDirectOwners.delete(role)
    await this.stopOwnedBuffer(role, generation, owner.routeGeneration, true)
  }

  private releaseActiveSlot(role: StreamId): void {
    const active = this.activeSlots.get(role)
    if (!active) return
    this.activeSlots.delete(role)
    active.request?.abort()
    active.selection.mediaRelease?.()
  }

  private async cleanupFailedAttempt(role: StreamId, generation: number, pending: PendingAttempt, stopDirectBuffer: boolean): Promise<void> {
    if (this.pendingAttempts.get(role) === pending) this.pendingAttempts.delete(role)
    pending.request?.abort()
    if (stopDirectBuffer && generation === this.latestGenerations.get(role)) {
      await this.stopUncommittedDirect(role, generation)
      if (generation === this.latestGenerations.get(role) && !this.activeSlots.has(role)) {
        if (this.directBufferStartedGeneration.get(role) === generation) this.directBufferStartedGeneration.delete(role)
        this.youtubeCache.delete(role)
        await this.deps.buffer.stop(role)
      }
    }
  }

  private async cleanupSupersededAttempt(role: StreamId, generation: number, pending: PendingAttempt): Promise<void> {
    if (this.pendingAttempts.get(role) === pending) this.pendingAttempts.delete(role)
    pending.request?.abort()
    await this.stopUncommittedDirect(role, generation)
  }

  private appendStreamNotice(role: StreamId, generation: number, stream: ResolvedStream, notice: string): ResolveResult {
    const notes = [...stream.notes ?? [], notice]
    const updated: ResolvedStream = { ...stream, notes }
    const active = this.activeSlots.get(role)
    if (active && active.generation === generation && !this.disposed) {
      active.publicStream = updated
      active.selection.stream = { ...active.selection.stream, notes }
    }
    return { ok: true, stream: structuredClone(updated) }
  }

  async switchQuality(role: StreamId, quality: string, retainSeconds?: number): Promise<ResolveResult> {
    const activeSlot = this.activeSlots.get(role)
    const selected = activeSlot?.selection ?? this.pendingAttempts.get(role)?.selection
    const option = selected?.stream.qualities?.find(item => item.id === quality)
    if (!selected || !option) {
      return { ok: false, failure: { code: 'unsupported-url', message: '该片源没有此画质', hint: '请重新载入片源' } }
    }
    const nextRetainSeconds = retainSeconds !== undefined && isValidBufferRetentionSeconds(retainSeconds)
      ? retainSeconds
      : selected.retainSeconds
    const platform = selected.stream.platform
    if (selected.stream.quality === quality || (platform !== 'huya' && platform !== 'bilibili')) {
      const diagnostic = platform === 'youtube' ? this.deps.diagnostics?.begin(role) : undefined
      try {
        const result = stripInternalFailure(await this.resolveAttempt(
          selected.input, selected.platform, role, quality, selected.preferAdaptive, selected.direct, selected.stream.sourceRoom, diagnostic,
          {
            preserveActive: true,
            reuseYoutubeCache: platform === 'youtube',
            ...(selected.preferHighestQuality !== undefined ? { preferHighestQuality: selected.preferHighestQuality } : {}),
            ...(selected.compactStream !== undefined ? { compactStream: selected.compactStream } : {}),
            ...(nextRetainSeconds !== undefined ? { retainSeconds: nextRetainSeconds } : {}),
            ...(selected.excludeVideoCodecs?.length ? { excludeVideoCodecs: selected.excludeVideoCodecs } : {}),
          },
        ))
        diagnostic?.finish(result.ok ? 'resolved' : 'failed', result.ok
          ? { stage: 'buffer', status: 'resolved' }
          : { stage: 'resolve', status: 'failed', code: diagnosticCode(result.failure.reason ?? result.failure.code) })
        return result
      } catch (error) {
        diagnostic?.finish('failed', { stage: 'resolve', status: 'failed', code: errorDiagnosticCode(error) })
        throw error
      }
    }

    const previousQuality = selected.stream.quality
    const huyaBudget: FallbackBudget = { remaining: MAX_HUYA_AUTH_FALLBACKS }
    const triedHuya = new Set<string>([quality])
    const pending = this.resolveAttempt(
      selected.input, selected.platform, role, quality, selected.preferAdaptive, selected.direct, selected.stream.sourceRoom, undefined,
      {
        preserveActive: true,
        preserveOnNoopSwitch: platform === 'bilibili',
        allowHuyaAuthFallback: false,
        allowBilibiliCodecFallback: true,
        excludedHuyaQualities: triedHuya,
        huyaFallbackBudget: huyaBudget,
        ...(selected.preferHighestQuality !== undefined ? { preferHighestQuality: selected.preferHighestQuality } : {}),
        ...(selected.compactStream !== undefined ? { compactStream: selected.compactStream } : {}),
        ...(nextRetainSeconds !== undefined ? { retainSeconds: nextRetainSeconds } : {}),
      },
    )
    const generation = this.latestGenerations.get(role)
    const result = await pending
    if (result.ok || generation !== this.latestGenerations.get(role) || this.disposed) return stripInternalFailure(result)

    const huyaCdnExhausted = platform === 'huya' && result.failure.reason === 'huya-no-untried-cdn'
    // Never treat room-page/API WAF 403 or resolve failures as quality refusal, and never rebuild a live buffer for them.
    if (result.failure.source === 'page' || (result.failure.stage === 'resolve' && !huyaCdnExhausted)) {
      return stripInternalFailure(result)
    }

    const mediaDenied = isMediaAuthDeniedFailure(result.failure)
    const canRecover = (platform === 'huya' && (mediaDenied || option.videoCodec === 'hevc' || (huyaCdnExhausted && isHuyaRestrictedQuality(option)))) || platform === 'bilibili'
    if (!canRecover) return stripInternalFailure(result)

    const platformLabel = platform === 'huya' ? '虎牙' : '哔哩哔哩'

    // If staged switching kept the previous active buffer genuinely alive and healthy, preserve it without rebuilding.
    const stillActive = this.activeSlots.get(role)
    if (stillActive && stillActive === activeSlot && this.isActiveSlotHealthy(role, stillActive)) {
      const notice = mediaDenied
        ? `${platformLabel}拒绝播放 ${option.label}，已恢复原清晰度。请在官网确认该画质的观看权限`
        : `暂时无法播放${platformLabel} ${option.label}，已恢复原清晰度`
      return this.appendStreamNotice(role, stillActive.generation, stillActive.publicStream, notice)
    }

    // Non-staged buffer was disturbed: restore the previous tier first.
    let refreshedQualities: readonly QualityOption[] = selected.stream.qualities ?? []
    if (previousQuality && previousQuality !== quality && (platform !== 'huya' || huyaBudget.remaining > 0)) {
      if (platform === 'huya') huyaBudget.remaining--
      const restorePending = this.resolveAttempt(
        selected.input, selected.platform, role, previousQuality, selected.preferAdaptive, selected.direct, selected.stream.sourceRoom, undefined,
        {
          allowHuyaAuthFallback: false,
          allowBilibiliCodecFallback: true,
          ...(selected.preferHighestQuality !== undefined ? { preferHighestQuality: selected.preferHighestQuality } : {}),
          ...(selected.compactStream !== undefined ? { compactStream: selected.compactStream } : {}),
          ...(selected.retainSeconds !== undefined ? { retainSeconds: selected.retainSeconds } : {}),
        },
      )
      const restoreGeneration = this.latestGenerations.get(role)
      const restored = await restorePending
      if (restoreGeneration === undefined || restoreGeneration !== this.latestGenerations.get(role) || this.disposed) {
        return stripInternalFailure(restored)
      }
      if (restored.ok) {
        const restoredExact = restored.stream.quality === previousQuality
        const actualLabel = qualityLabel(restored.stream)
        const notice = restoredExact
          ? (mediaDenied
            ? `${platformLabel}拒绝播放 ${option.label}，已恢复原清晰度。请在官网确认该画质的观看权限`
            : `暂时无法播放${platformLabel} ${option.label}，已恢复原清晰度`)
          : (mediaDenied
            ? `${platformLabel}拒绝播放 ${option.label}，已自动切换为 ${actualLabel}。请在官网确认该画质的观看权限`
            : `暂时无法播放${platformLabel} ${option.label}，已自动切换为 ${actualLabel}`)
        return this.appendStreamNotice(role, restoreGeneration, restored.stream, notice)
      }
      if (restored.failure.code === 'unsupported-url' && restored.failure.availableQualities) {
        refreshedQualities = restored.failure.availableQualities
      }
      if (platform !== 'huya' || !mediaDenied || (!isMediaAuthDeniedFailure(restored.failure) && restored.failure.code !== 'unsupported-url')) {
        return stripInternalFailure(result)
      }
    }

    if (platform !== 'huya' || !mediaDenied) return stripInternalFailure(result)

    // Both the requested tier and the previous tier were refused. Fall back to the next non-4K/VIP tier
    // under the single shared candidate budget.
    if (previousQuality) triedHuya.add(previousQuality)
    let fallbackCandidates = orderHuyaFallbackQualities(refreshedQualities, triedHuya, false, false, selected.preferHighestQuality === true)
    while (fallbackCandidates.length > 0 && huyaBudget.remaining > 0) {
      const nextCandidate = fallbackCandidates.shift()!
      if (triedHuya.has(nextCandidate.id)) continue
      triedHuya.add(nextCandidate.id)
      huyaBudget.remaining--
      const fallbackPending = this.resolveAttempt(
        selected.input, selected.platform, role, nextCandidate.id, selected.preferAdaptive, selected.direct, selected.stream.sourceRoom, undefined,
        {
          allowHuyaAuthFallback: true,
          excludedHuyaQualities: triedHuya,
          huyaFallbackBudget: huyaBudget,
          deniedHuyaLabel: option.label,
          ...(selected.preferHighestQuality !== undefined ? { preferHighestQuality: selected.preferHighestQuality } : {}),
          ...(selected.compactStream !== undefined ? { compactStream: selected.compactStream } : {}),
          ...(nextRetainSeconds !== undefined ? { retainSeconds: nextRetainSeconds } : {}),
        },
      )
      const fallbackGeneration = this.latestGenerations.get(role)
      const fallback = await fallbackPending
      if (fallbackGeneration === undefined || fallbackGeneration !== this.latestGenerations.get(role) || this.disposed) {
        return stripInternalFailure(fallback)
      }
      if (fallback.ok) return fallback
      if (fallback.failure.code === 'unsupported-url') {
        if (fallback.failure.availableQualities) {
          fallbackCandidates = orderHuyaFallbackQualities(fallback.failure.availableQualities, triedHuya, false, false, selected.preferHighestQuality === true)
        }
        continue
      }
      return stripInternalFailure(result)
    }
    return stripInternalFailure(result)
  }

  async stop(
    role: StreamId,
    expected?: { expectedProducerId?: number; expectedBufferGeneration?: number; expectedUrl?: string },
  ): Promise<void> {
    if (!isStreamId(role)) return
    if (expected) {
      // Producer-scoped stop: only tear down if the role still owns the exact rejected producer
      // (invariant across internal reconnects) and no newer pending attempt has already started.
      if (this.pendingAttempts.has(role) || this.uncommittedDirectOwners.has(role)) return
      const active = this.activeSlots.get(role)
      if (!active) return
      if (expected.expectedProducerId !== undefined) {
        if (active.generation !== expected.expectedProducerId) return
      } else {
        if (expected.expectedBufferGeneration !== undefined && active.bufferGeneration !== expected.expectedBufferGeneration) {
          return
        }
        if (expected.expectedUrl !== undefined && active.publicStream.url !== expected.expectedUrl) {
          return
        }
      }
    }
    const stoppedGeneration = ++this.generationSequence
    this.latestGenerations.set(role, stoppedGeneration)
    // Detach all current owners synchronously BEFORE any await so a newer resolve() starting
    // while candidate discard is awaiting can never have its slot or buffer clobbered by this stop().
    const pending = this.pendingAttempts.get(role)
    if (pending) {
      this.pendingAttempts.delete(role)
      pending.cancelWait?.()
      pending.request?.abort()
    }
    const previousDirect = this.uncommittedDirectOwners.get(role)
    this.uncommittedDirectOwners.delete(role)
    const previousActive = this.activeSlots.get(role)
    this.releaseActiveSlot(role)
    this.youtubeCache.delete(role)
    const oldRouteGens = [...new Set([previousActive?.bufferRouteGeneration, previousDirect?.routeGeneration].filter((v): v is string => Boolean(v)))]
    // Immediately cancel known old route generations BEFORE awaiting discard so an overlapping
    // resolve() (even one that later fails) can never leave an in-flight start() orphaned.
    const targetedStop = this.deps.buffer.stopGeneration && oldRouteGens.length > 0
      ? Promise.all(oldRouteGens.map(routeGen => this.deps.buffer.stopGeneration!(role, routeGen).catch(() => {})))
      : Promise.resolve()
    try {
      await Promise.all([
        targetedStop,
        ...(pending?.discard ? [pending.discard().catch(() => {})] : []),
      ])
      if (this.latestGenerations.get(role) === stoppedGeneration) {
        await this.deps.buffer.stop(role)
      }
    } finally {
      if (this.latestGenerations.get(role) === stoppedGeneration) {
        this.latestGenerations.delete(role)
        this.lastBufferStates.delete(role)
        this.lastEmittedStates.delete(role)
        this.directBufferStartedGeneration.delete(role)
      }
    }
  }

  subscribe(listener: (state: BufferState) => void): () => void {
    const first = this.subscribers.size === 0
    this.subscribers.add(listener)
    if (first) {
      this.bufferUnsubscribe = this.deps.buffer.subscribe(raw => {
        const enriched = this.enrichBufferState(raw)
        this.lastBufferStates.set(raw.role, raw)
        this.emitSubscriberState(enriched)
      })
    } else {
      for (const raw of this.lastBufferStates.values()) {
        try { listener(this.enrichBufferState(raw)) } catch { /* Isolate observers. */ }
      }
    }
    return () => {
      this.subscribers.delete(listener)
      if (this.subscribers.size === 0 && this.bufferUnsubscribe) {
        this.bufferUnsubscribe()
        this.bufferUnsubscribe = undefined
        this.lastBufferStates.clear()
        this.lastEmittedStates.clear()
      }
    }
  }
  private bumpYouTubeAuthGeneration(): void {
    this.youtubeAuthGeneration++
    this.youtubeCache.clear()
    for (const listener of [...this.youtubeAuthListeners]) {
      try { listener() } catch { /* Isolate listeners. */ }
    }
  }

  login: AcquisitionService['login'] = async (platform) => {
    if (platform === 'youtube') this.bumpYouTubeAuthGeneration()
    try { return await this.deps.logins.login(platform) }
    finally {
      if (platform === 'youtube') this.bumpYouTubeAuthGeneration()
    }
  }
  loginStatus: AcquisitionService['loginStatus'] = () => this.deps.logins.loginStatus()
  logout: AcquisitionService['logout'] = async (platform) => {
    if (platform === 'youtube') this.bumpYouTubeAuthGeneration()
    try { return await this.deps.logins.logout(platform) }
    finally {
      if (platform === 'youtube') this.bumpYouTubeAuthGeneration()
    }
  }

  dispose(): void {
    this.disposed = true
    this.youtubeAuthListeners.clear()
    this.bufferUnsubscribe?.()
    this.bufferUnsubscribe = undefined
    this.subscribers.clear()
    this.lastBufferStates.clear()
    this.lastEmittedStates.clear()
    for (const [role, pending] of this.pendingAttempts) {
      pending.cancelWait?.()
      pending.request?.abort()
      void pending.discard?.().catch(() => {})
      this.pendingAttempts.delete(role)
    }
    for (const role of [...this.activeSlots.keys()]) {
      this.releaseActiveSlot(role)
    }
    this.uncommittedDirectOwners.clear()
    this.directBufferStartedGeneration.clear()
    this.latestGenerations.clear()
    this.youtubeCache.clear()
  }

  private enrichBufferState(raw: BufferState): BufferState {
    const { runId: _runId, packetProgress: _packetProgress, ...publicRaw } = raw
    const active = this.activeSlots.get(publicRaw.role)
    if (active && (!publicRaw.generation || !active.bufferRouteGeneration || publicRaw.generation === active.bufferRouteGeneration)) {
      if (publicRaw.state === 'failed' || publicRaw.state === 'stopped') active.healthy = false
      else if (publicRaw.state === 'buffering' || publicRaw.state === 'ready' || publicRaw.state === 'reconnecting' || publicRaw.state === 'stalled') active.healthy = true
      if (publicRaw.state === 'buffering' || publicRaw.state === 'ready') active.lastDeterministicRefusal = undefined
      if (publicRaw.state !== 'stopped') {
        const restoredRefusal = publicRaw.state === 'reconnecting' || publicRaw.state === 'failed'
          ? (extractDeterministicRefusalFailure(publicRaw.failure)
            ?? (publicRaw.reason === 'source-resolve-failed' || publicRaw.failure?.code === 'source-resolve-failed'
              ? active.lastDeterministicRefusal
              : undefined))
          : undefined
        return {
          ...publicRaw,
          ...(restoredRefusal ? { failure: restoredRefusal } : {}),
          stream: bufferStreamMetadata(active.publicStream),
        }
      }
    }
    return { ...publicRaw }
  }

  private emitSubscriberState(state: BufferState): void {
    const { runId: _runId, packetProgress: _packetProgress, ...publicState } = state
    const serialized = JSON.stringify(publicState)
    if (this.lastEmittedStates.get(publicState.role) === serialized) return
    this.lastEmittedStates.set(publicState.role, serialized)
    for (const listener of this.subscribers) {
      try { listener(structuredClone(publicState)) } catch { /* Isolate observers. */ }
    }
  }

  private scheduleMetadataSync(role: StreamId, slot: ActiveSlot): void {
    if (this.subscribers.size === 0) return
    queueMicrotask(() => {
      if (this.disposed || this.subscribers.size === 0 || this.activeSlots.get(role) !== slot) return
      const base = this.deps.buffer.stateOf?.(role) ?? this.lastBufferStates.get(role)
      if (!base || base.state === 'stopped') return
      const state: BufferState = {
        ...base,
        url: slot.publicStream.url,
        ...(slot.bufferRouteGeneration ? { generation: slot.bufferRouteGeneration } : {}),
        stream: bufferStreamMetadata(slot.publicStream),
      }
      this.emitSubscriberState(state)
    })
  }

  describe(role: StreamId): ResolvedStream | null {
    const value = this.activeSlots.get(role)?.publicStream
    return value ? structuredClone(value) : null
  }

  /** Internal watch authority and metrics. The renderer supplies neither room nor CDN. */
  watchSource(role: StreamId): { room: string; cdn: string; bytes: number; generation: string } | null {
    const active = this.activeSlots.get(role)
    const selection = active?.selection
    if (!active || !selection || selection.stream.platform !== 'douyu' || !selection.stream.sourceRoom || !selection.readBytes) return null
    const bytes = selection.readBytes()
    if (!Number.isSafeInteger(bytes) || bytes < 0) return null
    return {
      room: selection.stream.sourceRoom,
      cdn: selection.stream.douyuWatchCdn ?? '',
      bytes,
      generation: `${active.generation}:${selection.mediaRevision}`,
    }
  }

  async restart(
    role: StreamId,
    options?: { excludeVideoCodecs?: readonly YouTubeLowBitrateCodec[]; retainSeconds?: number },
  ): Promise<ResolveResult> {
    const selected = this.activeSlots.get(role)?.selection
    if (!selected) return refusal('播放会话尚未就绪')
    const excludeVideoCodecs = mergeExcludeVideoCodecs(selected.excludeVideoCodecs, options?.excludeVideoCodecs)
    const nextRetainSeconds = options?.retainSeconds !== undefined && isValidBufferRetentionSeconds(options.retainSeconds)
      ? options.retainSeconds
      : selected.retainSeconds
    let targetQuality = selected.quality
    if (selected.stream.platform === 'youtube' && excludeVideoCodecs?.length) {
      const excludedSet = new Set<string>(excludeVideoCodecs)
      const matched = selected.stream.qualities?.find(option => option.id === (selected.quality ?? selected.stream.quality))
      const currentCodec = matched?.videoCodec ?? selected.stream.videoCodec
      const isExactFormatId = Boolean(targetQuality && targetQuality !== 'auto' && !/^\d{2,4}p(?:\d{1,3}(?:\.\d+)?)?$/i.test(targetQuality))
      if (isExactFormatId && currentCodec && excludedSet.has(currentCodec)) {
        targetQuality = youtubeReconnectFallbackQuality(selected.quality, selected.stream.quality, selected.stream.qualities)
      }
    }
    return this.resolve(
      selected.input,
      selected.platform,
      role,
      targetQuality,
      selected.preferAdaptive,
      selected.direct,
      selected.stream.sourceRoom,
      excludeVideoCodecs,
      selected.preferHighestQuality,
      selected.compactStream,
      nextRetainSeconds,
    )
  }

  private isYouTubeAuthProofLive(proof: YouTubeAuthProof | undefined): boolean {
    if (!proof) return false
    return proof.authGeneration === this.youtubeAuthGeneration && !proof.authSignal?.aborted
  }

  private async verifyYouTubeAuthProof(
    proof: YouTubeAuthProof | undefined,
    signal?: AbortSignal,
    timeoutMs = AUTH_VERIFY_TIMEOUT_MS,
  ): Promise<boolean> {
    if (!proof || proof.authKey === null || !this.isYouTubeAuthProofLive(proof)) return false
    const currentKey = await this.youtubeAuthKeyBounded(signal, timeoutMs)
    return currentKey !== null && currentKey === proof.authKey && this.isYouTubeAuthProofLive(proof)
  }

  private async youtubeAuthKeyBounded(signal?: AbortSignal, timeoutMs = AUTH_VERIFY_TIMEOUT_MS): Promise<string | null> {
    try {
      return await this.awaitWithDeadline(this.youtubeAuthKey(), timeoutMs, signal)
    } catch {
      return null
    }
  }

  private isYouTubeCacheEntryLive(role: StreamId, entry: CachedYouTubeMetadata): boolean {
    return this.youtubeCache.get(role) === entry
      && entry.authGeneration === this.youtubeAuthGeneration
      && !entry.authSignal?.aborted
      && Date.now() < entry.expiresAt
  }

  private async youtubeAuthSnapshot(): Promise<{ key: string; loggedIn: boolean | null } | null> {
    const generation = this.youtubeAuthGeneration
    try {
      const revision = this.deps.logins.youtubeAuthRevision
        ? await this.deps.logins.youtubeAuthRevision()
        : null
      const status = await this.deps.logins.loginStatus()
      const yt = status?.youtube
      const summary = yt
        ? {
            loggedIn: Boolean(yt.loggedIn),
            loginSource: yt.loginSource ?? null,
            nickname: yt.nickname ?? null,
            expiresAt: yt.expiresAt ?? null,
            hasSessionCookies: Boolean(yt.hasSessionCookies),
            authKeysPresent: [...(yt.authKeysPresent ?? [])].sort(),
          }
        : 'unreported'
      const key = createHash('sha256')
        .update(JSON.stringify([generation, revision ?? null, summary]))
        .digest('hex')
      return { key, loggedIn: yt ? Boolean(yt.loggedIn) : null }
    } catch {
      return null
    }
  }

  private async youtubeAuthKey(): Promise<string | null> {
    return (await this.youtubeAuthSnapshot())?.key ?? null
  }

  private async storeYouTubeMetadataCacheBounded(
    role: StreamId,
    stream: ResolvedStream,
    info: unknown,
    network: NetworkContext,
    expectedAuthGeneration: number,
    expectedAuthKey: string | null,
    adaptiveExtracted: boolean,
    isCurrent: () => boolean,
    cacheExtra?: MediaConfigKeyExtra,
  ): Promise<void> {
    let writeActive = true
    const writeTask = this.storeYouTubeMetadataCache(
      role,
      stream,
      info,
      network,
      expectedAuthGeneration,
      expectedAuthKey,
      adaptiveExtracted,
      () => writeActive && isCurrent(),
      cacheExtra,
    )
    try {
      await this.awaitWithDeadline(writeTask, CACHE_WRITE_TIMEOUT_MS, network.signal)
    } catch {
      // Optional cache snapshotting never blocks or fails playback; disable late write-back.
      writeActive = false
    } finally {
      writeActive = false
    }
  }

  private async storeYouTubeMetadataCache(
    role: StreamId,
    stream: ResolvedStream,
    info: unknown,
    network: NetworkContext,
    expectedAuthGeneration: number,
    expectedAuthKey: string | null,
    adaptiveExtracted: boolean,
    isCurrent: () => boolean,
    cacheExtra?: MediaConfigKeyExtra,
  ): Promise<void> {
    if (!/^[A-Za-z0-9_-]{11}$/.test(stream.channel)
      || expectedAuthKey === null
      || this.youtubeAuthGeneration !== expectedAuthGeneration
      || !isCurrent()) return
    const binding = getYouTubeExtractionBinding(info)
    if (binding && (!binding.authReliable || binding.authSignal?.aborted || binding.cookiesInvalidated || binding.extractionRouteKey === null)) return
    const fixedRouteDigest = fixedPolicyRouteDigest(network)
    // Require either YtDlpRunner's actual extraction route binding OR an explicit URL-independent fixed route contract.
    // Never substitute a post-hoc watch-URL probe for unknown dynamic/PAC extraction provenance.
    if (!binding && fixedRouteDigest === null) return
    const streamUrls = youtubeStreamMediaUrls(stream)
    const allUrls = youtubeInfoMediaUrls(stream, info)
    if (!streamUrls.length || !allUrls.length) return
    const routeNetwork = binding?.ipv4Preferred ? withNetworkDirectIpv4(network, binding.ipv4Strict) : network
    const [authSnapshot, candidateRouteKeys] = await Promise.all([
      this.youtubeAuthSnapshot(),
      resolveCandidateRouteMap(routeNetwork, allUrls),
    ])
    const extractionUrl = binding?.extractionUrl
    const extractionRouteKey = binding ? binding.extractionRouteKey : fixedRouteDigest
    const fixedRoute = fixedRouteDigest !== null && !binding
    if (!isCurrent()
      || this.youtubeAuthGeneration !== expectedAuthGeneration
      || binding?.authSignal?.aborted
      || binding?.cookiesInvalidated
      || authSnapshot === null
      || authSnapshot.key !== expectedAuthKey
      || candidateRouteKeys === null
      || extractionRouteKey === null) return
    if (fixedRoute && [...candidateRouteKeys.values()].some(digest => digest !== extractionRouteKey)) return
    if (binding && authSnapshot.loggedIn !== null && binding.credentialed !== authSnapshot.loggedIn) return
    // Credentialed cache entries require either YtDlpRunner's LoginManager authSignal binding
    // or an explicit youtubeAuthRevision counter so same-summary external cookie replacements
    // can never reuse old-account signed URLs.
    if (!binding && authSnapshot.loggedIn === true && !this.deps.logins.youtubeAuthRevision) return
    this.youtubeCache.set(role, {
      channel: stream.channel,
      info,
      expiresAt: Date.now() + YOUTUBE_SWITCH_CACHE_TTL_MS,
      mediaConfigKey: mediaNetworkConfigKey(network, cacheExtra),
      fixedRoute,
      ...(extractionUrl ? { extractionUrl } : {}),
      extractionRouteKey,
      ...(binding?.authSignal ? { authSignal: binding.authSignal } : {}),
      candidateRouteKeys,
      streamUrls,
      authGeneration: expectedAuthGeneration,
      authKey: authSnapshot.key,
      adaptiveExtracted,
      ...(binding?.ipv4Preferred ? { ipv4Preferred: true, ipv4Strict: binding.ipv4Strict } : {}),
    })
  }

  private async awaitWithDeadline<T>(task: Promise<T>, deadlineMs: number, signal?: AbortSignal): Promise<T> {
    void task.catch(() => {})
    return await new Promise<T>((resolve, reject) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const cleanup = () => {
        if (timer !== undefined) clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
      }
      const finishResolve = (value: T) => {
        if (settled) return
        settled = true
        cleanup()
        resolve(value)
      }
      const finishReject = (error: unknown) => {
        if (settled) return
        settled = true
        cleanup()
        reject(error)
      }
      const onAbort = () => finishReject(new Error('片源操作已取消'))
      if (signal?.aborted) { onAbort(); return }
      signal?.addEventListener('abort', onAbort, { once: true })
      if (deadlineMs > 0) {
        timer = setTimeout(() => {
          finishReject(new StreamFailureError({
            stage: 'resolve',
            code: 'connection-timeout',
            message: '获取直播地址超时，请重试',
          }))
        }, deadlineMs)
      }
      task.then(finishResolve, finishReject)
    })
  }

  private async awaitBounded<T>(network: NetworkContext, adaptive: boolean, task: Promise<T>): Promise<T> {
    const signal = network.signal
    const zeroTimeout = network.media?.startupTimeoutMs === 0
    if (!signal && !zeroTimeout) return await task
    const budgetMs = adaptive ? ZERO_TIMEOUT_ADAPTIVE_NO_PROGRESS_MS : ZERO_TIMEOUT_NO_PROGRESS_MS
    void task.catch(() => {})
    return await new Promise<T>((resolve, reject) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const cleanup = () => {
        if (timer !== undefined) clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
      }
      const finishResolve = (value: T) => {
        if (settled) return
        settled = true
        cleanup()
        resolve(value)
      }
      const finishReject = (error: unknown) => {
        if (settled) return
        settled = true
        cleanup()
        reject(error)
      }
      const onAbort = () => finishReject(new Error('片源操作已取消'))
      if (signal?.aborted) { onAbort(); return }
      signal?.addEventListener('abort', onAbort, { once: true })
      if (zeroTimeout) {
        timer = setTimeout(() => {
          finishReject(new StreamFailureError({
            stage: 'resolve',
            code: 'connection-timeout',
            message: '获取直播地址超时，请重试',
          }))
        }, budgetMs)
      }
      task.then(finishResolve, finishReject)
    })
  }

  private async runWithExtractionGuard<T>(
    network: NetworkContext,
    adaptive: boolean,
    task: (guardedNetwork: NetworkContext) => Promise<T>,
  ): Promise<T> {
    if (network.media?.startupTimeoutMs !== 0) {
      return await task(network)
    }
    const budgetMs = adaptive ? ZERO_TIMEOUT_ADAPTIVE_NO_PROGRESS_MS : ZERO_TIMEOUT_NO_PROGRESS_MS
    const extractAbort = new AbortController()
    const guardedNetwork: NetworkContext = {
      ...network,
      signal: network.signal ? AbortSignal.any([network.signal, extractAbort.signal]) : extractAbort.signal,
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        extractAbort.abort()
        reject(new StreamFailureError({
          stage: 'resolve',
          code: 'connection-timeout',
          message: '获取直播地址超时，请重试',
        }))
      }, budgetMs)
    })
    void timeoutPromise.catch(() => {})
    const work = task(guardedNetwork)
    void work.catch(() => {})
    try {
      return await Promise.race([work, timeoutPromise])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  private async resolveInput(
    input: string,
    platform?: PlatformKind,
    quality?: string,
    preferAdaptive = false,
    hlsOnly = false,
    confirmedRoom?: string,
    network: NetworkContext = networkContext(this.detectInputPlatform(input, platform)),
    diagnostic?: DiagnosticAttemptSink,
    direct?: DirectStreamOptions,
    lineAttempt = 0,
    extra: {
      disableDolby?: boolean
      excludeFormats?: ReadonlySet<'fmp4' | 'ts' | 'flv'>
      requiredVideoCodec?: 'avc' | 'hevc'
      preferredVideoCodec?: 'avc' | 'hevc'
      requiredAudioCodec?: 'aac' | 'eac3'
      maxQuality?: number
      excludeEndpoints?: ReadonlySet<string>
      preferHardwareCodecs?: boolean
      preferHighestQuality?: boolean
      compactStream?: boolean
      excludeVideoCodecs?: readonly YouTubeLowBitrateCodec[]
      excludeFormatIds?: ReadonlySet<string>
      youtubeAdaptive?: boolean
      youtubeMetadata?: { info?: unknown; onInfo?: (info: unknown) => void }
    } = {},
  ): Promise<ResolveResult> {
    if (isRtmpScheme(input) && hasExplicitDirectHeaders(direct)) {
      return { ok: false, failure: { code: 'unsupported-url', message: 'RTMP 直播流不支持自定义 HTTP 请求头' } }
    }
    const resolver = createResolverDeps(this.deps.proxy, (url) => url, this.deps.fetchImpl, network)
    const detected = hasExplicitDirectHeaders(direct)
      ? 'direct'
      : this.detectInputPlatform(input, platform)
    const adaptiveExtraction = extra.youtubeAdaptive ?? !hlsOnly
    const preferLowBitrateCodec = isYouTubePreferLowBitrateEnabled(network.media)
    const platformHost = this.deps.platformHost
    const builtinEnabled = this.deps.builtinPlatformsEnabled ?? platformHost?.builtinPlatformsEnabled ?? true

    let result: ResolveResult
    if (detected && detected !== 'direct' && (platformHost?.isPluginOwned(detected) || !builtinEnabled)) {
      const normalizedFallbackUrl = extractFallbackHttpUrl(input)
      const fallbackPlatform = !platformHost?.isPluginOwned(detected) && !builtinEnabled && normalizedFallbackUrl
        ? platformHost?.getFallbackPlatformId() ?? null
        : null
      const targetPlatform = fallbackPlatform ?? detected
      const effectiveInput = fallbackPlatform && normalizedFallbackUrl ? normalizedFallbackUrl : input
      if (!platformHost) {
        result = pluginRequiredFailure(detected)
      } else {
        const delegated = await platformHost.resolveStream(targetPlatform, {
          input: effectiveInput,
          platform: targetPlatform,
          ...(quality !== undefined ? { quality } : {}),
          ...(preferAdaptive ? { preferAdaptive: true } : {}),
          ...(extra.preferHighestQuality !== undefined ? { preferHighestQuality: extra.preferHighestQuality } : {}),
          ...(extra.compactStream ? { compactStream: true } : {}),
          ...(hlsOnly ? { hlsOnly: true } : {}),
          ...(preferLowBitrateCodec ? { preferLowBitrateCodec: true } : {}),
          ...(extra.preferHardwareCodecs === false ? { preferHardwareCodecs: false } : {}),
          ...(extra.excludeVideoCodecs?.length ? { excludeVideoCodecs: [...extra.excludeVideoCodecs] } : {}),
          ...(extra.excludeFormatIds?.size ? { excludeFormatIds: [...extra.excludeFormatIds] } : {}),
          ...(extra.disableDolby ? { disableDolby: true } : {}),
          ...(extra.excludeFormats?.size ? { excludeFormats: [...extra.excludeFormats] } : {}),
          ...(extra.requiredVideoCodec ? { requiredVideoCodec: extra.requiredVideoCodec } : {}),
          ...(extra.preferredVideoCodec ? { preferredVideoCodec: extra.preferredVideoCodec } : {}),
          ...(extra.requiredAudioCodec ? { requiredAudioCodec: extra.requiredAudioCodec } : {}),
          ...(extra.maxQuality !== undefined ? { maxQuality: extra.maxQuality } : {}),
          ...(lineAttempt > 0 ? { lineAttempt } : {}),
          ...(extra.excludeEndpoints?.size ? { excludeEndpoints: [...extra.excludeEndpoints] } : {}),
          ...(confirmedRoom ? { confirmedRoom } : {}),
        }, network.signal)
        result = delegated ?? pluginRequiredFailure(detected)
        if (result.ok && extra.youtubeMetadata?.onInfo) {
          const handleId = getPluginStreamExtractionHandle(result.stream)
          const record = handleId ? platformHost.getToolsBridge()?.resolveHandle(handleId) : null
          if (record?.info !== undefined) {
            extra.youtubeMetadata.onInfo(record.info)
          }
        }
      }
    } else {
      if (detected && detected !== 'direct') {
        platformHost?.recordBuiltinCall(detected, 'stream')
      }
      result = await resolveStream(input, {
        ...resolver, quality, preferAdaptive, hlsOnly,
        ...(extra.preferHighestQuality !== undefined ? { preferHighestQuality: extra.preferHighestQuality } : {}),
        ...(extra.compactStream ? { compactStream: true } : {}),
        ...(preferLowBitrateCodec ? { preferLowBitrateCodec: true } : {}),
        ...(extra.preferHardwareCodecs === false ? { preferHardwareCodecs: false } : {}),
        ...(extra.excludeVideoCodecs?.length ? { excludeVideoCodecs: extra.excludeVideoCodecs } : {}),
        ...(extra.excludeFormatIds?.size ? { excludeFormatIds: [...extra.excludeFormatIds] } : {}),
        ...(lineAttempt > 0 ? { lineAttempt } : {}),
        ...(extra.disableDolby ? { disableDolby: true } : {}),
        ...(extra.excludeFormats?.size ? { excludeFormats: extra.excludeFormats } : {}),
        ...(extra.requiredVideoCodec ? { requiredVideoCodec: extra.requiredVideoCodec } : {}),
        ...(extra.preferredVideoCodec ? { preferredVideoCodec: extra.preferredVideoCodec } : {}),
        ...(extra.requiredAudioCodec ? { requiredAudioCodec: extra.requiredAudioCodec } : {}),
        ...(extra.maxQuality !== undefined ? { maxQuality: extra.maxQuality } : {}),
        ...(extra.excludeEndpoints?.size ? { excludeEndpoints: extra.excludeEndpoints } : {}),
        ...(direct?.headers ? { directHeaders: direct.headers } : {}),
        ...(direct?.label ? { directLabel: direct.label } : {}),
        resolveDouyuRoom: this.deps.resolveDouyuRoom ?? createDouyuRoomResolver(this.deps.proxy, this.deps.fetchImpl, this.deps.dns, network).resolve,
        ...(confirmedRoom ? (() => {
          const cached = this.douyuIdentityCache.get(confirmedRoom)
          return {
            douyuRoomIdentity: {
              room: confirmedRoom,
              inputRoom: cached?.displayRoom ?? confirmedRoom,
              ...(cached?.displayRoom ? { displayRoom: cached.displayRoom } : {}),
              ...(cached?.streamerName ? { streamerName: cached.streamerName } : {}),
            },
          }
        })() : {}),
        ...(detected === 'bilibili' ? { fetchBilibiliAnchorName: (uid: string) => this.fetchBilibiliAnchor(uid, network) } : {}),
        runYtDlp: async url => {
          if (extra.youtubeMetadata?.info !== undefined) return extra.youtubeMetadata.info
          const info = await (diagnostic
            ? this.deps.runYtDlp(url, adaptiveExtraction, network, event => diagnostic.record(event))
            : this.deps.runYtDlp(url, adaptiveExtraction, network))
          extra.youtubeMetadata?.onInfo?.(info)
          return info
        },
        douyuCookie: detected === 'douyu' ? await this.deps.logins.cookieHeader('douyu') : undefined,
        cookieHeader: detected === 'bilibili' || detected === 'huya'
          ? (cookiePlatform, requestUrl) => cookiePlatform === detected ? this.deps.logins.cookieHeader(cookiePlatform, requestUrl) : Promise.resolve('')
          : undefined,
        douyinCookieHeader: detected === 'douyin' ? requestUrl => this.deps.logins.cookieHeader('douyin', requestUrl) : undefined,
        twitchAuthorization: detected === 'twitch' && this.deps.logins.twitchAuthorization
          ? requestUrl => this.deps.logins.twitchAuthorization!(requestUrl)
          : undefined,
      }, platform)
    }
    if (!result.ok) {
      const availableQualities = result.failure.availableQualities
      const sanitized = sanitizedFailure(result)
      if (!sanitized.ok && availableQualities) {
        return { ok: false, failure: { ...sanitized.failure, availableQualities } }
      }
      return sanitized
    }
    if (result.stream.platform === 'douyu' && result.stream.sourceRoom && (result.stream.displayRoom || result.stream.streamerName)) {
      if (this.douyuIdentityCache.size >= 64) {
        const oldest = this.douyuIdentityCache.keys().next().value
        if (oldest !== undefined) this.douyuIdentityCache.delete(oldest)
      }
      this.douyuIdentityCache.set(result.stream.sourceRoom, {
        ...(result.stream.displayRoom ? { displayRoom: result.stream.displayRoom } : {}),
        ...(result.stream.streamerName ? { streamerName: result.stream.streamerName } : {}),
      })
    }
    const isRtmp = result.stream.platform === 'direct' && isRtmpScheme(result.stream.url)
    if (network.media && result.stream.platform === 'direct' && !isRtmp) {
      if (!/\.(?:m3u8?|mp4|m4v|m4s|webm|ogv|mov|mkv|flv|xs|ts|m2ts|aac)$/i.test(new URL(result.stream.url).pathname)) {
        result.stream.kind = await probeMediaKind(result.stream.url, result.stream.headers, this.deps.proxy, network, this.deps.fetchImpl)
      }
      if (result.stream.kind === 'hls') {
        result.stream = await inspectDirectHlsStream(result.stream, quality, this.deps.proxy, network, this.deps.fetchImpl)
      }
    }
    // Actual media connections own DNS and route validation; do not resolve the same target here.
    for (const raw of [result.stream.url, ...(result.stream.audioUrl ? [result.stream.audioUrl] : [])]) {
      if (isRtmpScheme(raw)) {
        const parsed = parseRtmpUrl(raw)
        if (!parsed.ok) throw new ProxyError(parsed.reason === 'bad-scheme' ? 'bad-scheme' : 'invalid-url', parsed.message)
        continue
      }
      const checked = checkUrlSyntax(raw, mediaRequestPolicy(this.deps.proxy))
      if (!checked.ok) throw new ProxyError(checked.reason, '媒体地址未通过安全检查')
      if (checked.url.username || checked.url.password) throw new ProxyError('invalid-url', '媒体地址不能包含登录凭据')
    }
    if (result.stream.adaptive) {
      for (const raw of [result.stream.adaptive.videoUrl, result.stream.adaptive.audioUrl]) {
        const target = checkUrlSyntax(raw, { ...this.deps.proxy, hosts: ['*.googlevideo.com'], allowNonStandardPorts: false })
        if (!target.ok || target.url.protocol !== 'https:' || target.url.port || target.url.username || target.url.password) {
          throw new ProxyError('host-not-allowed', '自适应媒体地址未通过安全检查')
        }
      }
    }
    return result
  }

  private createStateWait(
    role: StreamId,
    generation: number,
    adaptive = false,
    startupTimeoutMs?: number,
    minBufferSeconds = 0,
    subscribeBuffer = true,
    ignoreRouteGeneration?: string,
  ) {
    let cancel = () => {}
    let failDeterministic: (failure: StreamFailure) => void = () => {}
    let failAuthChanged = () => {}
    let active = false
    let onState: (state: BufferState) => void = () => {}
    const promise = new Promise<BufferState | undefined>((resolve, reject) => {
      let settled = false
      let release = () => {}
      let timer: ReturnType<typeof setTimeout> | undefined
      let sawActiveState = false
      let lastCompleteSegments = 0
      let lastSeconds = 0
      let sawPlayableMedia = false
      let lastPacketRunId: number | undefined
      let lastPacketProgress = 0
      let unsealedRunFailures = 0
      let lastFailureKey: string | undefined
      let lastFailure: StreamFailure | undefined
      const finish = (outcome: () => void) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        timer = undefined
        release()
        outcome()
      }
      const normalizeStateFailure = (state: BufferState): StreamFailure => {
        const refusalFailure = extractDeterministicRefusalFailure(state.failure)
        if (refusalFailure) return refusalFailure
        return state.failure
          ? (state.failure.stage === 'http' && !state.failure.source ? { ...state.failure, source: 'media' as const } : state.failure)
          : { stage: 'playback-not-ready' as const, code: state.reason ?? 'buffer-failed', message: '无法获取直播画面，请重试' }
      }
      // Playback owns the wait budget; when startupTimeoutMs === 0 (unlimited total startup),
      // keep a bounded no-progress watchdog that resets only on forward media progress so a
      // dead or stalled candidate cannot hang startup or staged switches indefinitely.
      const timeoutMs = this.deps.readyTimeoutMs ?? startupTimeoutMs ?? (adaptive ? 480_000 : 60_000)
      const noProgressGuard = timeoutMs === 0
      const watchTimeoutMs = timeoutMs > 0
        ? timeoutMs
        : (adaptive ? ZERO_TIMEOUT_ADAPTIVE_NO_PROGRESS_MS : ZERO_TIMEOUT_NO_PROGRESS_MS)
      const armTimer = () => {
        clearTimeout(timer)
        timer = setTimeout(() => {
          const failure = noProgressGuard && lastFailure
            ? lastFailure
            : { stage: 'playback-not-ready' as const, code: 'first-video-timeout', message: '等待直播画面超时，请重试' }
          finish(() => reject(new StreamFailureError(failure)))
        }, watchTimeoutMs)
      }
      armTimer()
      onState = (state: BufferState) => {
        if (!active || state.role !== role) return
        if (ignoreRouteGeneration && state.generation && state.generation === ignoreRouteGeneration) return
        if (generation !== this.latestGenerations.get(role) || this.disposed) {
          finish(() => reject(new Error('片源已替换')))
          return
        }
        if (state.state === 'failed') {
          finish(() => reject(new StreamFailureError(normalizeStateFailure(state))))
          return
        }
        if (state.state === 'stopped') {
          if (sawActiveState || !subscribeBuffer) {
            finish(() => reject(new StreamFailureError({ stage: 'playback-not-ready', code: 'buffer-failed', message: '本地缓冲已停止，请重试' })))
          }
          return
        }
        sawActiveState = true
        if (state.state === 'reconnecting') {
          const refusalFailure = extractDeterministicRefusalFailure(state.failure)
          if (refusalFailure) {
            finish(() => reject(new StreamFailureError(refusalFailure)))
            return
          }
        }
        if (state.state === 'stalled' || state.state === 'reconnecting') {
          if (state.failure) lastFailure = normalizeStateFailure(state)
          const failureKey = typeof state.runId === 'number'
            ? `run:${state.runId}`
            : typeof state.attempt === 'number'
              ? `attempt:${state.attempt}`
              : `event:${lastPacketRunId ?? 'none'}:${lastPacketProgress}:${lastCompleteSegments}`
          if (failureKey !== lastFailureKey) {
            lastFailureKey = failureKey
            unsealedRunFailures += 1
          }
        }
        const completeSegments = state.completeSegments ?? 0
        const playableMedia = state.hasVideo === true || state.audioOnly === true
        const sealedProgressed = completeSegments > lastCompleteSegments || state.seconds > lastSeconds
        let packetAdvanced = false
        if (state.state === 'buffering'
          && typeof state.runId === 'number'
          && typeof state.packetProgress === 'number'
          && state.packetProgress > 0) {
          if (state.runId !== lastPacketRunId) {
            const firstRun = lastPacketRunId === undefined
            lastPacketRunId = state.runId
            lastPacketProgress = state.packetProgress
            if (firstRun && unsealedRunFailures === 0) packetAdvanced = true
          } else if (state.packetProgress > lastPacketProgress) {
            lastPacketProgress = state.packetProgress
            if (unsealedRunFailures <= MAX_UNSEALED_RUN_FAILURES_FOR_PACKET_RENEWAL) packetAdvanced = true
          }
        }
        const progressed = sealedProgressed || (playableMedia && !sawPlayableMedia)
        if (progressed) {
          if (sealedProgressed) {
            unsealedRunFailures = 0
            lastFailureKey = undefined
          }
          lastCompleteSegments = Math.max(lastCompleteSegments, completeSegments)
          lastSeconds = Math.max(lastSeconds, state.seconds)
          if (playableMedia) sawPlayableMedia = true
          if (state.state === 'buffering' || state.state === 'ready') lastFailure = undefined
          if (noProgressGuard) armTimer()
        } else if (packetAdvanced && noProgressGuard) {
          armTimer()
        }
        if ((state.state === 'buffering' || state.state === 'ready') && playableMedia
          && completeSegments > 0 && (minBufferSeconds > 0 ? state.seconds >= minBufferSeconds : state.seconds > 0)) {
          finish(() => resolve({ ...state }))
        }
      }
      if (subscribeBuffer) {
        release = this.deps.buffer.subscribe(onState)
      }
      cancel = () => finish(() => resolve(undefined))
      failDeterministic = (failure: StreamFailure) => {
        const checked = buildDeterministicRefusalFailure(failure.code, failure.detail)
        if (checked) finish(() => reject(new StreamFailureError(checked)))
      }
      failAuthChanged = () => finish(() => reject(new AuthChangedError()))
    })
    // start() / stage() itself can fail before the caller reaches its await.
    void promise.catch(() => {})
    return { promise, cancel, failDeterministic, failAuthChanged, activate: () => { active = true }, onState }
  }
}

function sanitizeStreamNotes(notes: readonly string[] | undefined): string[] {
  if (!notes?.length) return []
  const cleaned: string[] = []
  for (const raw of notes) {
    if (typeof raw !== 'string') continue
    const trimmed = raw.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim()
    if (!trimmed || trimmed.length > 160) continue
    if (/:\/\/|[/\\]|token=|sig=|cookie|authorization|\.(?:m3u8|flv|mp4|ts|json|log)\b/i.test(trimmed)) continue
    cleaned.push(trimmed)
    if (cleaned.length >= 4) break
  }
  return cleaned
}

function bufferStreamMetadata(stream: ResolvedStream): BufferStreamMetadata {
  return {
    ...(stream.quality !== undefined ? { quality: stream.quality } : {}),
    ...(stream.videoCodec ? { videoCodec: stream.videoCodec } : {}),
    ...(stream.audioCodec ? { audioCodec: stream.audioCodec } : {}),
    ...(stream.qualities ? { qualities: structuredClone(stream.qualities) } : {}),
    ...(stream.bufferGeneration !== undefined ? { bufferGeneration: stream.bufferGeneration } : {}),
    ...(stream.bufferRetainSeconds !== undefined ? { bufferRetainSeconds: stream.bufferRetainSeconds } : {}),
    ...(stream.producerId !== undefined ? { producerId: stream.producerId } : {}),
    ...(stream.lowLatency ? { lowLatency: true } : {}),
    ...(stream.notes !== undefined ? { notes: sanitizeStreamNotes(stream.notes) } : {}),
  }
}

function toPublicStream(
  stream: ResolvedStream,
  url: string,
  bufferGeneration: number,
  notes: string[],
  producerId: number,
  lowLatency?: boolean,
  bufferRetainSeconds?: number,
): ResolvedStream {
  const {
    headers: _headers,
    audioUrl: _audioUrl,
    adaptive: _adaptive,
    mediaAccess: _access,
    douyuWatchCdn: _cdn,
    inputContainer: _inputContainer,
    cdnLineCount: _cdnLineCount,
    ...publicStream
  } = stream
  return {
    ...publicStream,
    url,
    kind: 'hls',
    requiresProxy: false,
    bufferGeneration,
    ...(bufferRetainSeconds !== undefined ? { bufferRetainSeconds } : {}),
    producerId,
    ...(lowLatency ? { lowLatency: true } : {}),
    notes,
  }
}

function extractBufferRouteGeneration(url: string): string | undefined {
  const match = /^app:\/\/app\/buffer\/[^/]+\/[^/]+\/([^/]+)\/index\.m3u8$/.exec(url)
  return match?.[1]
}

function stripInternalFailure(result: ResolveResult): ResolveResult {
  if (result.ok || result.failure.availableQualities === undefined) return result
  const { availableQualities: _unused, ...clean } = result.failure
  return { ok: false, failure: clean }
}

function isYouTubeHlsCappedQuality(quality: string | undefined): boolean {
  if (!quality || quality === 'auto') return false
  const size = /^(\d{2,4})p(?:\d{1,3}(?:\.\d+)?)?$/i.exec(quality)
  return Boolean(size && Number(size[1]) <= 1080)
}

function isYouTubeHlsFallbackEligible(failure: ResolveFailure): boolean {
  if (failure.code === 'needs-manual-url') return true
  return failure.code === 'unsupported-url' && Boolean(failure.availableQualities?.length)
}

function youtubeReconnectFallbackQuality(
  requestedQuality: string | undefined,
  currentQualityId: string | undefined,
  qualities: ResolvedStream['qualities'],
): string {
  if (requestedQuality && /^(\d{2,4})p(?:\d{1,3}(?:\.\d+)?)?$/i.test(requestedQuality)) {
    return requestedQuality
  }
  const matched = qualities?.find(option => option.id === (currentQualityId ?? requestedQuality))
  if (matched?.height && matched.height > 0) {
    return matched.fps && matched.fps > 0 ? `${matched.height}p${matched.fps}` : `${matched.height}p`
  }
  return '1080p'
}

function buildDeterministicRefusalFailure(code: string, detail?: StreamFailure['detail']): StreamFailure | undefined {
  if (!DETERMINISTIC_REFUSAL_CODES.has(code)) return undefined
  let base: StreamFailure | undefined
  if (isYouTubeRefusal(code)) {
    base = {
      stage: 'resolve',
      code,
      reason: code,
      message: YOUTUBE_REFUSALS[code].message,
      nonRetryable: true,
    }
  } else if (code === 'not-live') {
    base = {
      stage: 'resolve',
      code: 'not-live',
      message: '直播当前未开始或受限制',
      nonRetryable: true,
    }
  } else if (code === 'room-not-found') {
    base = {
      stage: 'resolve',
      code: 'room-not-found',
      message: '未找到该直播间',
      nonRetryable: true,
    }
  } else if (code === 'room-banned') {
    base = {
      stage: 'resolve',
      code: 'room-banned',
      reason: 'room-banned',
      message: '直播间正在整改或已被封禁',
      nonRetryable: true,
    }
  } else if (code === 'login-required') {
    base = {
      stage: 'resolve',
      code: 'login-required',
      message: '平台要求登录或登录信息已失效',
      nonRetryable: true,
    }
  }
  if (!base) return undefined
  const safeDetail = sanitizeRefusalDetail(base, detail)
  return safeDetail ? { ...base, detail: safeDetail } : base
}

function extractDeterministicRefusalFailure(failure: StreamFailure | undefined): StreamFailure | undefined {
  if (!failure) return undefined
  const direct = buildDeterministicRefusalFailure(failure.code, failure.detail)
  if (direct) return direct
  const detail = failure.detail
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return undefined
  if (typeof detail.reason === 'string') {
    const fromReason = buildDeterministicRefusalFailure(detail.reason, detail)
    if (fromReason) return fromReason
  }
  if (typeof detail.code === 'string') {
    const fromCode = buildDeterministicRefusalFailure(detail.code, detail)
    if (fromCode) return fromCode
  }
  return undefined
}

function reconnectFailureCode(failure: ResolveFailure): string {
  if (failure.reason && (
    failure.code === 'upstream-error'
    || failure.code === 'restricted'
    || failure.code === 'login-required'
    || failure.code === 'not-live'
    || failure.reason === 'huya-no-untried-cdn'
  )) {
    return failure.reason
  }
  return failure.code
}

function reconnectFailureDetail(failure: ResolveFailure): ResolveFailure['detail'] {
  const base = failure.detail
  if (!failure.reason) return base
  if (!base || typeof base !== 'object' || Array.isArray(base)) {
    return { code: failure.code, reason: failure.reason }
  }
  if (base.reason !== undefined) return base
  return {
    ...base,
    ...(base.code === undefined ? { code: failure.code } : {}),
    reason: failure.reason,
  }
}

function deterministicRefusalResult(error: unknown): ResolveResult | undefined {
  if (!(error instanceof StreamFailureError)) return undefined
  const { failure } = error
  const safeDetail = sanitizeRefusalDetail(failure, failure.detail)
  if (isYouTubeRefusal(failure.code)) {
    return {
      ok: false,
      failure: {
        code: 'restricted',
        stage: failure.stage,
        reason: failure.code,
        ...YOUTUBE_REFUSALS[failure.code],
        ...(safeDetail === undefined ? {} : { detail: safeDetail }),
      },
    }
  }
  if (failure.code === 'not-live') {
    return {
      ok: false,
      failure: {
        code: 'not-live',
        stage: failure.stage,
        reason: 'not-live',
        message: '直播当前未开始或受限制',
        hint: '请检查地址及开播状态，也可粘贴视频直链',
        ...(safeDetail === undefined ? {} : { detail: safeDetail }),
      },
    }
  }
  if (failure.code === 'room-not-found') {
    return {
      ok: false,
      failure: {
        code: 'room-not-found',
        stage: failure.stage,
        reason: 'room-not-found',
        message: '未找到该直播间',
        hint: '请检查地址及开播状态，也可粘贴视频直链',
        ...(safeDetail === undefined ? {} : { detail: safeDetail }),
      },
    }
  }
  if (failure.code === 'room-banned') {
    return {
      ok: false,
      failure: {
        code: 'restricted',
        stage: failure.stage,
        reason: 'room-banned',
        message: '直播间正在整改或已被封禁',
        hint: '请在对应平台官网确认直播间状态',
        ...(safeDetail === undefined ? {} : { detail: safeDetail }),
      },
    }
  }
  if (failure.code === 'login-required') {
    return {
      ok: false,
      failure: {
        code: 'login-required',
        stage: failure.stage,
        reason: 'login-required',
        message: '平台要求登录或登录信息已失效',
        hint: '请在「设置 > 账号」登录后重新载入，也可粘贴视频直链',
        ...(safeDetail === undefined ? {} : { detail: safeDetail }),
      },
    }
  }
  return undefined
}

function addHttpUrl(target: Set<string>, raw: string | undefined): void {
  if (!raw || target.size >= MAX_YOUTUBE_ROUTE_SNAPSHOT_URLS) return
  try {
    const parsed = new URL(raw)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      target.add(parsed.href)
    }
  } catch { /* Ignore non-URL inputs. */ }
}

function addAdaptiveMediaUrls(target: Set<string>, raw: string | undefined): void {
  if (!raw) return
  addHttpUrl(target, raw)
  try {
    const parsed = new URL(raw)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      parsed.searchParams.set('sq', '0')
      addHttpUrl(target, parsed.href)
    }
  } catch { /* Ignore non-URL inputs. */ }
}

function youtubeStreamMediaUrls(stream: ResolvedStream): string[] {
  const urls = new Set<string>()
  addHttpUrl(urls, stream.url)
  addHttpUrl(urls, stream.audioUrl)
  addAdaptiveMediaUrls(urls, stream.adaptive?.videoUrl)
  addAdaptiveMediaUrls(urls, stream.adaptive?.audioUrl)
  return [...urls].sort()
}

function youtubeInfoMediaUrls(stream: ResolvedStream, info: unknown): string[] {
  const urls = new Set<string>()
  for (const url of youtubeStreamMediaUrls(stream)) addHttpUrl(urls, url)
  const hls = youtubeFormats(info)
  for (const item of hls) addHttpUrl(urls, item.url)
  for (const item of youtubeSeparatedHlsFormats(info, 0)) {
    addHttpUrl(urls, item.url)
    addHttpUrl(urls, item.audioUrl)
  }
  for (const item of youtubeAdaptiveFormats(info, 0)) {
    addAdaptiveMediaUrls(urls, item.url)
    addAdaptiveMediaUrls(urls, item.adaptive?.videoUrl)
    addAdaptiveMediaUrls(urls, item.adaptive?.audioUrl)
  }
  return [...urls].sort()
}

type MediaConfigKeyExtra = {
  preferHardwareCodecs?: boolean
  excludeVideoCodecs?: readonly YouTubeLowBitrateCodec[]
}

function mediaNetworkConfigKey(network: NetworkContext, extra?: MediaConfigKeyExtra): string {
  const excluded = [...new Set(extra?.excludeVideoCodecs ?? [])].sort()
  return createHash('sha256')
    .update(JSON.stringify([
      network.media?.routing ?? 'platform',
      network.media?.proxyUrl ?? '',
      activePlatformProxyUrl(network.media, 'youtube') ?? '',
      Boolean(network.media?.fallbackDirect),
      isYouTubePreferLowBitrateEnabled(network.media),
      Boolean(network.media?.youtubeForceIpv4),
      extra?.preferHardwareCodecs ?? true,
      excluded,
    ]))
    .digest('hex')
}

async function resolveCandidateRouteMap(network: NetworkContext, urls: readonly string[]): Promise<Map<string, string> | null> {
  if (!urls.length) return null
  try {
    const entries = await Promise.all(urls.map(async url => {
      const route = await network.route(url)
      const digest = youtubeSingleRouteDigest(route)
      return digest ? ([url, digest] as const) : null
    }))
    if (entries.some(entry => entry === null)) return null
    return new Map(entries as Array<readonly [string, string]>)
  } catch {
    return null
  }
}

const DIRECT_ROUTE_DIGEST = youtubeSingleRouteDigest({ kind: 'direct' })!
const DIRECT_IPV4_STRICT_ROUTE_DIGEST = youtubeSingleRouteDigest({ kind: 'direct', ipFamily: 4, ipFamilyStrict: true })!

function fixedPolicyRouteDigest(network: NetworkContext): string | null {
  if (network === directNetwork) return DIRECT_ROUTE_DIGEST
  if (network.media?.fallbackDirect) return null
  if (network.media?.routing === 'direct') {
    return network.media.youtubeForceIpv4 ? DIRECT_IPV4_STRICT_ROUTE_DIGEST : DIRECT_ROUTE_DIGEST
  }
  const fixedProxy = network.media?.routing === 'custom'
    ? network.media.proxyUrl
    : activePlatformProxyUrl(network.media, 'youtube')
  if (fixedProxy) {
    try {
      return youtubeSingleRouteDigest(parseCustomProxyRoute(fixedProxy))
    } catch {
      return null
    }
  }
  return null
}

function withSqZeroParam(raw: string): string | undefined {
  try {
    const parsed = new URL(raw)
    if (!parsed.searchParams.has('sq')) return undefined
    parsed.searchParams.set('sq', '0')
    return parsed.href
  } catch {
    return undefined
  }
}

function stripSqParam(raw: string): string | undefined {
  try {
    const parsed = new URL(raw)
    if (!parsed.searchParams.has('sq')) return undefined
    parsed.searchParams.delete('sq')
    return parsed.href
  } catch {
    return undefined
  }
}

type CacheRouteMatcher = {
  fixedRoute: boolean
  extractionRouteKey: string
  candidateRouteKeys: ReadonlyMap<string, string>
}

function exactOrBaseCachedRouteDigest(matcher: CacheRouteMatcher, parsed: URL, allowFixed = true): string | undefined {
  if (allowFixed && matcher.fixedRoute) return matcher.extractionRouteKey
  const exact = matcher.candidateRouteKeys.get(parsed.href)
  if (exact) return exact
  // Look up the verified sq=0 sample key first so URLSearchParams re-encoding (e.g. %20 -> +) matches cleanly.
  const withSqZero = withSqZeroParam(parsed.href)
  if (withSqZero) {
    const bySqZero = matcher.candidateRouteKeys.get(withSqZero)
    if (bySqZero) return bySqZero
  }
  const withoutSq = stripSqParam(parsed.href)
  if (withoutSq) {
    const byBase = matcher.candidateRouteKeys.get(withoutSq)
    if (byBase) return byBase
  }
  return undefined
}

function originFallbackCachedRouteDigest(matchers: readonly CacheRouteMatcher[], parsed: URL): string | undefined {
  const originDigests = new Set<string>()
  for (const matcher of matchers) {
    for (const [candidateUrl, digest] of matcher.candidateRouteKeys) {
      try {
        if (new URL(candidateUrl).origin === parsed.origin) originDigests.add(digest)
      } catch { /* Ignore invalid URLs. */ }
    }
  }
  return originDigests.size === 1 ? originDigests.values().next().value : undefined
}

function isSafeAdaptiveMediaUrl(raw: string): boolean {
  try {
    const url = new URL(raw)
    return url.protocol === 'https:' && !url.port && !url.username && !url.password
      && url.hostname.toLowerCase().endsWith('.googlevideo.com') && !/[\r\n\0]/.test(raw)
  } catch {
    return false
  }
}

/** Enforce egress consistency on every concrete URL fetched during a cached YouTube quality switch, including dynamic `?sq=<N>` requests. */
function createCacheBoundNetwork(
  network: NetworkContext,
  initial: CacheRouteMatcher,
): { network: NetworkContext; updateBinding: (next: CacheRouteMatcher) => void } {
  let activeMatcher: CacheRouteMatcher = initial
  let previousMatcher: CacheRouteMatcher | undefined
  return {
    updateBinding(next: CacheRouteMatcher) {
      previousMatcher = activeMatcher
      activeMatcher = next
    },
    network: {
      ...network,
      route: async (url: string) => {
        // Snapshot matchers BEFORE awaiting network.route() so an in-flight old-CDN route query
        // racing with a proactive refresh still validates against its verified binding.
        const currentSnapshot = activeMatcher
        const previousSnapshot = previousMatcher
        const resolved = await network.route(url)
        const digest = youtubeSingleRouteDigest(resolved)
        let parsed: URL | undefined
        try { parsed = new URL(url) } catch { parsed = undefined }
        const expected = parsed
          ? (exactOrBaseCachedRouteDigest(currentSnapshot, parsed, true)
            ?? (previousSnapshot ? exactOrBaseCachedRouteDigest(previousSnapshot, parsed, false) : undefined)
            ?? originFallbackCachedRouteDigest(previousSnapshot ? [currentSnapshot, previousSnapshot] : [currentSnapshot], parsed))
          : undefined
        if (digest === null || expected === undefined || digest !== expected) {
          throw new StreamFailureError({
            stage: 'proxy',
            code: 'proxy-route-changed',
            message: '代理出口已变更，正在重新获取直播地址',
          })
        }
        return resolved
      },
    },
  }
}

async function verifyYouTubeCachedRoutes(
  network: NetworkContext,
  entry: CachedYouTubeMetadata,
  targetUrls: readonly string[],
  cacheExtra?: MediaConfigKeyExtra,
): Promise<boolean> {
  if (mediaNetworkConfigKey(network, cacheExtra) !== entry.mediaConfigKey) return false
  if (!targetUrls.length) return false
  try {
    if (entry.extractionUrl) {
      const currentExtractionRoute = await network.route(entry.extractionUrl)
      if (youtubeSingleRouteDigest(currentExtractionRoute) !== entry.extractionRouteKey) return false
    } else if (!entry.fixedRoute || fixedPolicyRouteDigest(network) !== entry.extractionRouteKey) {
      return false
    }
    const checks = await Promise.all(targetUrls.map(async url => {
      const expected = entry.candidateRouteKeys.get(url)
      if (!expected) return false
      const route = await network.route(url)
      const digest = youtubeSingleRouteDigest(route)
      if (digest !== expected) return false
      if (entry.fixedRoute && digest !== entry.extractionRouteKey) return false
      return true
    }))
    return checks.every(Boolean)
  } catch {
    return false
  }
}

function parseYouTubeUrlExpireMs(raw: string): number | undefined {
  let url: URL
  try { url = new URL(raw) } catch { return undefined }
  const param = url.searchParams.get('expire') ?? /\/expire\/(\d{9,12})(?:\/|$)/i.exec(url.pathname)?.[1] ?? null
  if (param === null || !/^\d{9,12}$/.test(param)) return undefined
  const ms = Number(param) * 1000
  return Number.isSafeInteger(ms) && ms > 0 ? ms : undefined
}

function hasFreshYouTubeUrls(stream: ResolvedStream, now: number): boolean {
  const urls = [
    stream.url,
    ...(stream.audioUrl ? [stream.audioUrl] : []),
    ...(stream.adaptive ? [stream.adaptive.videoUrl, stream.adaptive.audioUrl] : []),
  ]
  for (const raw of urls) {
    const expireMs = parseYouTubeUrlExpireMs(raw)
    if (expireMs !== undefined && expireMs - now < YOUTUBE_URL_EXPIRE_MARGIN_MS) return false
  }
  return true
}

/** Proxied overseas live sources need a small cushion before releasing the player. */
function startupBufferSeconds(platform: PlatformKind, adaptiveHeight: number | undefined, network: NetworkContext): number {
  if (adaptiveHeight !== undefined) return adaptiveHeight >= 2160 ? 8 : 6
  if (platform === 'youtube' || platform === 'twitch' || network.media?.routing === 'custom') return 4
  return 0
}

function errorDiagnosticCode(error: unknown) {
  if (error instanceof StreamFailureError) return diagnosticCode(error.failure.code)
  if (error && typeof error === 'object' && 'code' in error) return diagnosticCode(error.code)
  if (error instanceof ProxyError) return diagnosticCode(error.reason)
  return 'unknown' as const
}

/** Keep offered retry options for this broadcast, never expired input URLs. */
function retainAdaptiveQualities(previous: ResolvedStream | undefined, current: ResolvedStream): ResolvedStream {
  if (previous?.platform !== 'youtube' || current.platform !== 'youtube' || previous.channel !== current.channel) return current
  const ids = new Set(current.qualities?.map(option => option.id))
  const retained = previous.qualities?.filter(option => option.adaptive && !ids.has(option.id)) ?? []
  if (!retained.length) return current
  return {
    ...current,
    qualities: [...current.qualities ?? [], ...retained]
      .sort((a, b) => (b.height ?? 0) - (a.height ?? 0) || (b.fps ?? 0) - (a.fps ?? 0)),
  }
}

function createOnceRelease(...callbacks: Array<(() => void) | undefined>): (() => void) | undefined {
  const active = callbacks.filter((fn): fn is () => void => typeof fn === 'function')
  if (!active.length) return undefined
  let released = false
  return () => {
    if (released) return
    released = true
    for (const fn of active) fn()
  }
}

function clampYouTubeHlsCap(selector: string): string | undefined {
  const sized = /^(\d{2,4})p(\d{1,3}(?:\.\d+)?)?$/i.exec(selector)
  if (!sized) return undefined
  const height = Math.min(Number(sized[1]), 1080)
  const fps = sized[2] ?? ''
  return `${height}p${fps}`
}

function mergeExcludeVideoCodecs(
  first?: readonly YouTubeLowBitrateCodec[],
  second?: readonly YouTubeLowBitrateCodec[],
): YouTubeLowBitrateCodec[] | undefined {
  const merged = new Set<YouTubeLowBitrateCodec>([...(first ?? []), ...(second ?? [])])
  if (!merged.size) return undefined
  const ordered: YouTubeLowBitrateCodec[] = []
  if (merged.has('av1')) ordered.push('av1')
  if (merged.has('vp9')) ordered.push('vp9')
  return ordered
}

/** Map YouTube quality choices for HLS-only fallback while preserving original height and fps caps. */
function youtubeHlsFallbackQuality(
  quality: string | undefined,
  qualities: ResolvedStream['qualities'],
  fallbackCap?: string,
  failedFormatIds?: ReadonlySet<string>,
): string {
  if (fallbackCap) {
    const clampedCap = clampYouTubeHlsCap(fallbackCap)
    if (clampedCap) return clampedCap
  }
  if (!quality || quality === 'auto') return '1080p'
  const clampedQuality = clampYouTubeHlsCap(quality)
  if (clampedQuality) return clampedQuality
  const matched = qualities?.find(option => option.id === quality)
  if (matched) {
    const fpsSuffix = matched.fps && matched.fps > 0 ? String(matched.fps) : ''
    if (matched.adaptive || failedFormatIds?.has(quality)) {
      const height = matched.height && matched.height <= 1080 ? matched.height : 1080
      return `${height}p${fpsSuffix}`
    }
    return (matched.height ?? Infinity) <= 1080 ? quality : `1080p${fpsSuffix}`
  }
  return '1080p'
}

function isLikelyNonAacDirectUrl(raw: string): boolean {
  try { return /\.(?:webm|opus|ogg|mp3)$/i.test(new URL(raw).pathname) }
  catch { return false }
}

function tagPageFailure(failure: StreamFailure): StreamFailure {
  return failure.stage === 'http' && !failure.source ? { ...failure, source: 'page' } : failure
}

function isHuyaRestrictedStream(
  stream: Pick<ResolvedStream, 'platform' | 'quality' | 'qualities'>,
  fallbackQuality?: string,
): boolean {
  if (stream.platform !== 'huya') return false
  const id = stream.quality ?? fallbackQuality
  if (!id || id === 'auto') return false
  const matched = stream.qualities?.find(option => option.id === id)
  return matched ? isHuyaRestrictedQuality(matched) : false
}

function isMediaAuthDeniedFailure(failure: { status?: number; source?: string }): boolean {
  return (failure.status === 401 || failure.status === 403) && failure.source === 'media'
}

function isCodecRemuxFailure(failure: { code?: string; reason?: string }): boolean {
  const code = failure.reason ?? failure.code
  return code === 'media-codec-unsupported' || code === 'media-format-invalid'
}

const BILIBILI_LOCAL_TRANSPORT_FAILURE_CODES = new Set([
  'dns-failed',
  'connection-refused',
  'tls-certificate',
  'tls-failed',
  'proxy-resolution-failed',
  'proxy-unreachable',
  'proxy-rejected',
  'proxy-failed',
  'media-network-boundary',
  'policy-rejected',
])

function isBilibiliPostPublishFormatFallbackFailure(lastRun: BufferLastRunInfo): boolean {
  if (lastRun.stable) return false
  if (lastRun.reason !== 'upstream-ended' && lastRun.reason !== 'upstream-stalled' && lastRun.reason !== 'playback-not-ready') {
    return false
  }
  if (lastRun.failure?.stage === 'proxy' || lastRun.failure?.stage === 'resolve') return false
  if (lastRun.failure?.code && BILIBILI_LOCAL_TRANSPORT_FAILURE_CODES.has(lastRun.failure.code)) return false
  return true
}

function qualityLabel(stream: ResolvedStream, fallbackId?: string): string {
  const id = stream.quality ?? fallbackId
  return stream.qualities?.find(option => option.id === id)?.label ?? (id === '0' ? '原画' : id ?? '所选画质')
}

function refusal(message: string): ResolveResult {
  return { ok: false, failure: { code: 'upstream-error', message, hint: '检查后重新载入，或使用媒体直链' } }
}

function failedResult(failure: StreamFailure): ResolveResult {
  return {
    ok: false,
    failure: {
      code: 'upstream-error',
      message: failure.message,
      stage: failure.stage,
      reason: failure.code,
      ...(failure.source ? { source: failure.source } : {}),
      ...(failure.detail === undefined ? {} : { detail: failure.detail }),
      ...(failure.status ? { status: failure.status } : {}),
    },
  }
}
