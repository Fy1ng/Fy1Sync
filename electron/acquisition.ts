import { randomUUID } from 'node:crypto'
import { createDouyuRoomResolver, type ResolveDouyuRoom } from '../server/platforms/douyuRoom'
import type { AcquisitionService } from '../server/api'
import { createResolverDeps, sanitizedFailure } from '../server/api'
import { mediaRequestPolicy, type ProxyConfig } from '../server/config'
import type { MediaAccess } from '../server/mediaAccess'
import { probeMediaKind } from '../server/mediaProbe'
import { inspectDirectHlsStream } from '../server/platforms/directHls'
import { detectPlatform, resolveStream, type PlatformKind, type QualityOption, type ResolveResult, type ResolvedStream } from '../server/platforms'
import { normalizeHuyaEndpoint, orderHuyaFallbackQualities } from '../server/platforms/huya'
import type { DirectStreamOptions } from '../src/core/directStream'
import { checkUrlSyntax, ProxyError, type Resolver } from '../server/safeFetch'
import { networkContext, type NetworkContext } from '../server/networkPolicy'
import { StreamFailureError, classifyNetworkFailure, type StreamFailure } from '../server/networkFailure'
import { isStreamId, type StreamId } from './streamIdentity'
import type { BufferInput, BufferManager, BufferStartOptions, BufferState, BufferStreamMetadata, StagedBuffer } from './bufferManager'
import type { LoginManager } from './login'
import type { YtDlpDiagnostic } from './ytdlp'
import type { AcquisitionDiagnosticRecorder, DiagnosticAttemptSink } from './diagnosticContracts'
import { diagnosticCode } from './diagnosticSanitizer'

type Selection = {
  input: string
  platform?: PlatformKind
  quality?: string
  preferAdaptive?: boolean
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
  allowHuyaAuthFallback?: boolean
  excludedHuyaQualities?: Set<string>
  huyaFallbackBudget?: FallbackBudget
  deniedHuyaLabel?: string
  allowBilibiliCodecFallback?: boolean
  disableDolby?: boolean
  excludeFormats?: Set<'fmp4' | 'ts' | 'flv'>
}

type CachedYouTubeMetadata = { channel: string; info: unknown; expiresAt: number; networkKey: string }
const YOUTUBE_SWITCH_CACHE_TTL_MS = 10 * 60_000
const YOUTUBE_URL_EXPIRE_MARGIN_MS = 10 * 60_000

const MAX_HUYA_AUTH_FALLBACKS = 5
const MAX_HUYA_PRE_SEGMENT_CDNS = 3
const MAX_BILIBILI_CODEC_FALLBACKS = 4

/** Only main-produced, checked inputs can reach the buffer's ffmpeg spawner. */
export class Acquisition implements AcquisitionService {
  private readonly activeSlots = new Map<StreamId, ActiveSlot>()
  private readonly youtubeCache = new Map<StreamId, CachedYouTubeMetadata>()
  private readonly latestGenerations = new Map<StreamId, number>()
  private readonly pendingAttempts = new Map<StreamId, PendingAttempt>()
  private readonly uncommittedDirectOwners = new Map<StreamId, UncommittedDirectOwner>()
  private readonly directBufferStartedGeneration = new Map<StreamId, number>()
  private readonly subscribers = new Set<(state: BufferState) => void>()
  private readonly lastBufferStates = new Map<StreamId, BufferState>()
  private readonly lastEmittedStates = new Map<StreamId, string>()
  private bufferUnsubscribe?: () => void
  private generationSequence = 0
  private bufferGenerationSequence = 0
  private disposed = false

  constructor(private readonly deps: {
    buffer: Pick<BufferManager, 'stop' | 'subscribe'> & {
      start: (role: StreamId, resolve: (hlsOnly?: boolean) => Promise<BufferInput>, options?: BufferStartOptions) => Promise<{ url: string; generation?: string }>
      stage?: BufferManager['stage']
      stopGeneration?: BufferManager['stopGeneration']
      stateOf?: BufferManager['stateOf']
    }
    logins: Pick<LoginManager, 'login' | 'loginStatus' | 'logout' | 'cookieHeader'> & { twitchAuthorization?: (requestUrl?: string) => Promise<string> }
    runYtDlp: (url: string, adaptive?: boolean, network?: NetworkContext, diagnostic?: (event: YtDlpDiagnostic) => void) => Promise<unknown>
    diagnostics?: AcquisitionDiagnosticRecorder
    proxy: ProxyConfig
    network?: (platform: PlatformKind | null) => NetworkContext
    mediaInput?: (url: string, headers: Record<string, string> | undefined, network: NetworkContext, access?: MediaAccess) => Promise<{ url: string; proxyUrl: string; readFailure?: () => StreamFailure | undefined; readBytes?: () => number; readCommercialBreak?: () => boolean; release?: () => void }>
    fetchImpl?: typeof fetch
    resolveDouyuRoom?: ResolveDouyuRoom
    dns?: Resolver
    readyTimeoutMs?: number
    ensureTools?: (platform: PlatformKind | null) => Promise<void>
  }) {}

  async resolve(input: string, platform: PlatformKind | undefined, role: StreamId, quality?: string, preferAdaptive = false, direct?: DirectStreamOptions, confirmedRoom?: string): Promise<ResolveResult> {
    const diagnostic = detectPlatform(input, platform) === 'youtube' ? this.deps.diagnostics?.begin(role) : undefined
    try {
      const result = stripInternalFailure(await this.resolveAttempt(input, platform, role, quality, preferAdaptive, direct, confirmedRoom, diagnostic))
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
        url: input, label: direct?.label ?? '本地测试源', requiresProxy: false, bufferGeneration,
      }
      this.activeSlots.set(role, {
        generation,
        bufferGeneration,
        selection: { input, platform, quality, preferAdaptive, ...(direct ? { direct } : {}), stream },
        publicStream: stream,
        healthy: true,
      })
      return { ok: true, stream: structuredClone(stream) }
    }
    if (!this.deps.proxy.enabled) return refusal('远程媒体读取已关闭')
    const detected = detectPlatform(input, platform)
    if (detected === 'youtube') await this.deps.ensureTools?.(detected)
    else this.youtubeCache.delete(role)
    if (generation !== this.latestGenerations.get(role) || this.disposed) return cancelled()

    const previousSlot = this.activeSlots.get(role)
    const sameSource = previousSlot?.selection.input === input && previousSlot.selection.platform === platform
      ? previousSlot.selection.stream : undefined
    const requestedAdaptive = sameSource?.qualities?.find(option => option.id === quality && option.adaptive)
    let fallbackHeight: number | undefined
    const routeNetwork = this.deps.network?.(detected) ?? networkContext(detected)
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

    const cacheNetworkKey = youtubeCacheKey(network)
    const reuseYoutubeCache = Boolean(options.reuseYoutubeCache)
    const cachedEntry = reuseYoutubeCache && detected === 'youtube' ? this.youtubeCache.get(role) : undefined
    const canTryCache = Boolean(
      cachedEntry && sameSource?.channel === cachedEntry.channel
      && cachedEntry.networkKey === cacheNetworkKey && Date.now() < cachedEntry.expiresAt,
    )
    let usedYoutubeCache = false
    let first: ResolveResult | undefined
    if (canTryCache && cachedEntry) {
      try {
        const candidate = await this.resolveInput(input, platform, quality, preferAdaptive, false, confirmedRoom, network, diagnostic, direct, 0, {
          disableDolby: options.disableDolby,
          excludeFormats: options.excludeFormats,
          youtubeMetadata: { info: cachedEntry.info },
        })
        if (candidate.ok && hasFreshYouTubeUrls(candidate.stream, Date.now())) {
          first = candidate
          usedYoutubeCache = true
        } else {
          this.youtubeCache.delete(role)
        }
      } catch {
        this.youtubeCache.delete(role)
      }
    }
    if (!first) {
      if (detected === 'youtube' && !reuseYoutubeCache) this.youtubeCache.delete(role)
      let capturedInfo: unknown
      try {
        first = await this.resolveInput(input, platform, quality, preferAdaptive, false, confirmedRoom, network, diagnostic, direct, 0, {
          disableDolby: options.disableDolby,
          excludeFormats: options.excludeFormats,
          youtubeMetadata: { onInfo: info => { capturedInfo = info } },
        })
      } catch (error) {
        await abortAndReleasePending()
        if (error instanceof ProxyError && error.reason !== 'dns-failed') throw error
        return failedResult(tagPageFailure(classifyNetworkFailure(error, 'resolve')))
      }
      if (first.ok && first.stream.platform === 'youtube' && capturedInfo !== undefined) {
        this.cacheYouTubeMetadata(role, first.stream.channel, capturedInfo, cacheNetworkKey)
      }
    }

    // A previously offered adaptive id can disappear when provider setup falls back
    // to the old extractor mode. Preserve playback instead of rejecting that switch.
    if (!first.ok && first.failure.code === 'unsupported-url' && detected === 'youtube' && requestedAdaptive?.height) {
      fallbackHeight = requestedAdaptive.height
      this.youtubeCache.delete(role)
      try {
        first = await this.resolveInput(input, platform, 'auto', false, true, undefined, network, diagnostic)
      } catch (error) {
        await abortAndReleasePending()
        if (error instanceof ProxyError && error.reason !== 'dns-failed') throw error
        return failedResult(tagPageFailure(classifyNetworkFailure(error, 'resolve')))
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

    if (detected !== 'youtube') await this.deps.ensureTools?.(detected)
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
      // Pin Huya's actual resolved quality ID across pre-segment CDN rotations so auto never drifts tiers mid-attempt.
      const attemptQuality = attemptFirst.stream.platform === 'huya'
        && (!currentQuality || currentQuality === 'auto')
        && attemptFirst.stream.quality
        ? attemptFirst.stream.quality
        : currentQuality
      let attemptActive = true
      let attemptCommitted = false
      let initial = true
      let reconnectAttempt = 0
      let downgradedToHls = Boolean(fallbackHeight)
      let hasPublishedSegment = false
      const triedHuyaEndpoints = new Set<string>()
      let latestPublishedUrl: string | undefined
      let latestPublishedRouteGen: string | undefined
      let lastResolvedStream: ResolvedStream = attemptFirst.stream
      const selection: Selection = {
        input,
        platform,
        quality: attemptQuality,
        preferAdaptive,
        ...(direct ? { direct } : {}),
        stream: retainAdaptiveQualities(sameSource, attemptFirst.stream),
      }
      pending.selection = selection
      const reconnectInput = attemptFirst.stream.platform === 'youtube' && /^[A-Za-z0-9_-]{11}$/.test(attemptFirst.stream.channel)
        ? `https://www.youtube.com/watch?v=${attemptFirst.stream.channel}` : input

      const prepare = async (hlsOnly = false): Promise<BufferInput> => {
        const reuse = initial && !hlsOnly
        const attemptIndex = reuse ? 0 : ++reconnectAttempt
        const reconnect = !reuse && detected === 'youtube' ? this.deps.diagnostics?.begin(role, hlsOnly ? 'hls-recovery' : 'reconnect') : undefined
        const stillOwned = () => attemptActive && !this.disposed && (
          attemptCommitted
            ? this.activeSlots.get(role)?.generation === generation
            : this.latestGenerations.get(role) === generation
        )
        let resolved: ResolveResult
        let capturedInfo: unknown
        if (!reuse && detected === 'youtube') this.youtubeCache.delete(role)
        try {
          const downgradeToHls = hlsOnly || downgradedToHls
          // Reconnecting a non-adaptive YouTube HLS stream skips the PO token provider and web adaptive extraction.
          const reconnectHlsOnly = downgradeToHls || (detected === 'youtube' && !selection.stream.adaptive)
          const targetQuality = downgradeToHls && detected === 'youtube'
            ? youtubeHlsFallbackQuality(attemptQuality, selection.stream.qualities)
            : (downgradeToHls ? 'auto' : attemptQuality)
          resolved = reuse
            ? attemptFirst
            : await this.resolveInput(reconnectInput, platform, targetQuality, downgradeToHls ? false : preferAdaptive, reconnectHlsOnly, selection.stream.sourceRoom, network, reconnect ?? diagnostic, selection.direct, attemptIndex, {
                disableDolby: biliDisableDolby,
                excludeFormats: biliExcludeFormats,
                ...(attemptFirst.stream.platform === 'huya' && !hasPublishedSegment && triedHuyaEndpoints.size > 0
                  ? { excludeEndpoints: triedHuyaEndpoints }
                  : {}),
                ...(reconnectHlsOnly ? {} : { youtubeMetadata: { onInfo: info => { capturedInfo = info } } }),
              })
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
          throw new StreamFailureError({
            stage: resolved.failure.stage ?? 'resolve',
            code: (resolved.failure.code === 'upstream-error' || resolved.failure.reason === 'huya-no-untried-cdn') && resolved.failure.reason
              ? resolved.failure.reason
              : resolved.failure.code,
            message: resolved.failure.message,
            ...(resolved.failure.status ? { status: resolved.failure.status } : {}),
            ...(resolved.failure.source ? { source: resolved.failure.source } : resolved.failure.status ? { source: 'page' } : {}),
            detail: resolved.failure.detail,
          })
        }
        if (!reuse && !hlsOnly && resolved.stream.platform === 'youtube' && capturedInfo !== undefined) {
          this.cacheYouTubeMetadata(role, resolved.stream.channel, capturedInfo, cacheNetworkKey)
        }
        const runResolvedStream = resolved.stream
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
        if (runResolvedStream.platform === 'huya' && !hasPublishedSegment) {
          triedHuyaEndpoints.add(normalizeHuyaEndpoint(runResolvedStream.url))
        }
        const droppedAdaptive = detected === 'youtube' && Boolean(selection.stream.adaptive) && !runResolvedStream.adaptive
        // Before first publication of a reconnect run, do not overwrite active publicStream yet:
        // defer metadata sync until BufferManager actually seals and publishes a segment from this run.
        if (!attemptCommitted) {
          selection.stream = retainAdaptiveQualities(selection.stream, runResolvedStream)
        }

        const headers = runResolvedStream.headers
          ?? (runResolvedStream.platform === 'bilibili' ? { Referer: 'https://live.bilibili.com/' } : undefined)
        const media = !runResolvedStream.adaptive && this.deps.mediaInput
          ? await this.deps.mediaInput(runResolvedStream.url, headers, network, runResolvedStream.mediaAccess)
          : undefined
        if (!stillOwned()) {
          media?.release?.()
          throw new Error('片源操作已取消')
        }
        let audioMedia: typeof media
        if (!runResolvedStream.adaptive && runResolvedStream.audioUrl && this.deps.mediaInput) {
          try { audioMedia = await this.deps.mediaInput(runResolvedStream.audioUrl, headers, network, runResolvedStream.mediaAccess) }
          catch (error) { media?.release?.(); throw error }
          if (!stillOwned()) {
            audioMedia?.release?.()
            media?.release?.()
            throw new Error('片源操作已取消')
          }
        }
        const route = media ? undefined : await network.route(runResolvedStream.url)
        if (!stillOwned()) {
          audioMedia?.release?.()
          media?.release?.()
          throw new Error('片源操作已取消')
        }
        // Commit HLS downgrade only after media registration and routing succeed.
        if (hlsOnly || droppedAdaptive) downgradedToHls = true
        selection.mediaRelease?.()
        selection.mediaRelease = createOnceRelease(media?.release, audioMedia?.release)
        selection.readBytes = (media?.readBytes || audioMedia?.readBytes) ? () => (media?.readBytes?.() ?? 0) + (audioMedia?.readBytes?.() ?? 0) : undefined
        selection.mediaRevision = (selection.mediaRevision ?? 0) + 1
        const directNonAac = runResolvedStream.platform === 'direct' && isLikelyNonAacDirectUrl(runResolvedStream.url)
        const selectedQuality = runResolvedStream.qualities?.find(option => option.id === runResolvedStream.quality)
        const videoCodec = runResolvedStream.videoCodec === 'hevc' || selectedQuality?.videoCodec === 'hevc' ? 'hevc' : undefined
        const applyPublishedRun = (publishedUrl: string, routeGen: string, containerRotated: boolean) => {
          hasPublishedSegment = true
          triedHuyaEndpoints.clear()
          selection.stream = retainAdaptiveQualities(selection.stream, runResolvedStream)
          selection.quality = selection.stream.quality ?? selection.quality
          latestPublishedUrl = publishedUrl
          latestPublishedRouteGen = routeGen
          const directOwner = this.uncommittedDirectOwners.get(role)
          if (directOwner?.generation === generation) {
            directOwner.routeGeneration = routeGen
          }
          const active = this.activeSlots.get(role)
          if (!active || active.selection !== selection) return
          const prev = active.publicStream
          const rotated = containerRotated || prev.url !== publishedUrl
          if (rotated) {
            active.bufferGeneration = ++this.bufferGenerationSequence
            active.bufferRouteGeneration = routeGen
          }
          const nextPublic = toPublicStream(
            selection.stream,
            publishedUrl,
            active.bufferGeneration,
            prev.notes ?? [],
          )
          const changed = rotated
            || prev.quality !== nextPublic.quality
            || prev.videoCodec !== nextPublic.videoCodec
            || prev.audioCodec !== nextPublic.audioCodec
            || JSON.stringify(prev.qualities) !== JSON.stringify(nextPublic.qualities)
          active.publicStream = nextPublic
          if (changed) this.scheduleMetadataSync(role, active)
        }
        const refreshAdaptive = runResolvedStream.adaptive
          ? async (refreshSignal: AbortSignal) => {
            if (!stillOwned() || refreshSignal.aborted) return undefined
            const refreshNetwork: NetworkContext = {
              ...network,
              signal: network.signal ? AbortSignal.any([network.signal, refreshSignal]) : refreshSignal,
            }
            const refreshed = await this.resolveInput(
              reconnectInput, platform, runResolvedStream.quality, false, false,
              selection.stream.sourceRoom, refreshNetwork, undefined, selection.direct, 0,
            ).catch(() => undefined)
            if (!refreshed?.ok || !stillOwned() || refreshSignal.aborted) return undefined
            return refreshed.stream.adaptive
          }
          : undefined
        return {
          url: media?.url ?? runResolvedStream.url,
          ...(runResolvedStream.audioUrl ? { audioUrl: audioMedia?.url ?? runResolvedStream.audioUrl } : {}),
          gatewayHls: Boolean(media && runResolvedStream.kind === 'hls'),
          network,
          proxyUrl: media?.proxyUrl ?? route?.proxyUrl ?? '',
          readFailure: (media?.readFailure || audioMedia?.readFailure) ? () => media?.readFailure?.() ?? audioMedia?.readFailure?.() : undefined,
          ...(runResolvedStream.platform === 'twitch' && media?.readCommercialBreak ? { readCommercialBreak: media.readCommercialBreak } : {}),
          headers: media ? undefined : runResolvedStream.headers
            ?? (!media && runResolvedStream.platform === 'bilibili' ? { Referer: 'https://live.bilibili.com/' } : undefined),
          ...(runResolvedStream.platform === 'direct' || runResolvedStream.platform === 'twitch' || runResolvedStream.audioUrl ? { fmp4: true } : {}),
          ...(directNonAac ? { aacAdtsToAsc: false } : {}),
          ...(runResolvedStream.adaptive ? { adaptive: runResolvedStream.adaptive, refreshAdaptive } : {}),
          ...(videoCodec ? { videoCodec } : {}),
          ...(runResolvedStream.audioCodec ? { audioCodec: runResolvedStream.audioCodec } : {}),
          ...(runResolvedStream.inputContainer ? { inputContainer: runResolvedStream.inputContainer } : {}),
          ...(runResolvedStream.platform === 'huya'
            ? { preSegmentAuthLimit: Math.min(Math.max(1, runResolvedStream.cdnLineCount ?? 1), MAX_HUYA_PRE_SEGMENT_CDNS) }
            : {}),
          onRunPublished: ({ url: publishedUrl, generation: routeGen, containerRotated }) => {
            applyPublishedRun(publishedUrl, routeGen, containerRotated)
          },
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
          ...(fallbackHeight ? { fallbackFromHeight: fallbackHeight } : {}),
        }
      }

      const minBufferSeconds = startupBufferSeconds(attemptFirst.stream.platform, attemptFirst.stream.adaptive?.height, network)
      const currentLive = this.activeSlots.get(role)
      const useStaged = Boolean(preserveActive && currentLive && this.isActiveSlotHealthy(role, currentLive) && this.deps.buffer.stage)
      let staged: StagedBuffer | undefined
      const readiness = useStaged
        ? this.createStateWait(role, generation, Boolean(attemptFirst.stream.adaptive), network.media?.startupTimeoutMs, minBufferSeconds, false)
        : this.createStateWait(role, generation, Boolean(attemptFirst.stream.adaptive), network.media?.startupTimeoutMs, minBufferSeconds, true)
      pending.cancelWait = readiness.cancel
      diagnostic?.record({ stage: 'buffer', status: 'started', adaptive: Boolean(attemptFirst.stream.adaptive) })

      try {
        let localUrl: string
        let routeGen: string | undefined
        if (useStaged) {
          const preallocatedStageGen = randomUUID()
          readiness.activate()
          staged = await this.deps.buffer.stage!(role, prepare, readiness.onState, { generation: preallocatedStageGen })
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
          // Strictly synchronous atomic handoff: zero await points between verifying generation,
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
        } else {
          // Pre-allocate the route generation synchronously BEFORE `buffer.start()` so a concurrent
          // `stop()` during `mkdir` already holds the exact handle and can never leave an orphan.
          const preallocatedRouteGen = randomUUID()
          this.releaseActiveSlot(role)
          this.uncommittedDirectOwners.set(role, { generation, routeGeneration: preallocatedRouteGen })
          this.directBufferStartedGeneration.set(role, generation)
          pending.discard = () => this.stopUncommittedDirect(role, generation)
          readiness.activate()
          const started = await this.deps.buffer.start(role, prepare, { generation: preallocatedRouteGen })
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
        }

        const notes = [...selection.stream.notes ?? []]
        if (attemptFirst.stream.platform === 'huya' && deniedHuyaLabel) {
          notes.push(`虎牙拒绝播放 ${deniedHuyaLabel}，已自动切换为 ${qualityLabel(selection.stream)}。请在官网确认该画质的观看权限`)
        } else if (attemptFirst.stream.platform === 'bilibili' && biliCodecNoticeLabel) {
          notes.push(`哔哩哔哩 ${biliCodecNoticeLabel} 音频或编码不兼容，已自动切换为 ${qualityLabel(selection.stream)}`)
        }
        selection.quality = selection.stream.quality ?? attemptQuality
        selection.stream = { ...selection.stream, notes }
        const bufferGeneration = ++this.bufferGenerationSequence
        const publicSelection = toPublicStream(selection.stream, localUrl, bufferGeneration, notes)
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
        readiness.cancel()
        selection.mediaRelease?.()
        if (staged) {
          await staged.discard()
          staged = undefined
        }
        // Preserve structured locator errors without passing subprocess diagnostics.
        if (error instanceof Error && 'tool' in error && 'code' in error) {
          await this.cleanupFailedAttempt(role, generation, pending, !useStaged)
          throw error
        }
        if (generation !== this.latestGenerations.get(role) || this.disposed) {
          await this.cleanupSupersededAttempt(role, generation, pending)
          return cancelled()
        }
        if (usedYoutubeCache) {
          // Cached URLs can be rejected after an external proxy switch (e.g. IP-bound 403).
          // Evict the cache and transparently retry with a fresh yt-dlp extraction.
          this.youtubeCache.delete(role)
          await this.cleanupFailedAttempt(role, generation, pending, !useStaged)
          if (generation === this.latestGenerations.get(role) && !this.disposed) {
            return this.resolveAttempt(input, platform, role, quality, preferAdaptive, direct, confirmedRoom, diagnostic, {
              ...options,
              reuseYoutubeCache: false,
            })
          }
          return cancelled()
        }
        const failure = classifyNetworkFailure(error, 'playback-not-ready')

        // Huya pre-first-segment media 401/403 downgrade to next non-4K/VIP candidate.
        const canFallbackHuya = options.allowHuyaAuthFallback !== false
          && attemptFirst.stream.platform === 'huya'
          && isMediaAuthDeniedFailure(failure)
          && huyaBudget.remaining > 0
        if (canFallbackHuya) {
          if (lastResolvedStream.quality !== undefined) triedHuyaQualities.add(lastResolvedStream.quality)
          if (attemptQuality && attemptQuality !== 'auto') triedHuyaQualities.add(attemptQuality)
          const latestQualities = lastResolvedStream.qualities ?? attemptFirst.stream.qualities ?? []
          let nextCandidates = orderHuyaFallbackQualities(latestQualities, triedHuyaQualities, false)
          if (nextCandidates.length > 0) {
            deniedHuyaLabel ??= qualityLabel(lastResolvedStream, attemptQuality)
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
                  nextCandidates = orderHuyaFallbackQualities(resolvedCandidate.failure.availableQualities, triedHuyaQualities, false)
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

        await this.cleanupFailedAttempt(role, generation, pending, !useStaged)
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
      const step = await resolveBounded(attemptQuality, { disableDolby: true, excludeFormats })
      if (step.outcome === 'abort') return step.result ? { kind: 'abort', result: step.result } : { kind: 'none' }
      if (step.outcome === 'ok' && step.resolved.stream.url !== failedStream.url && !isUpwardJump(step.resolved.stream)) {
        return { kind: 'candidate', resolved: step.resolved, quality: attemptQuality, disableDolby: true }
      }
    }
    // 2. Retry the same quality excluding the failing container format (e.g. skip FLV and pick fMP4/TS).
    if (failedStream.inputContainer && !excludeFormats.has(failedStream.inputContainer) && budget.remaining > 0) {
      const nextExcluded = new Set(excludeFormats)
      nextExcluded.add(failedStream.inputContainer)
      const step = await resolveBounded(attemptQuality, { disableDolby: true, excludeFormats: nextExcluded })
      if (step.outcome === 'abort') return step.result ? { kind: 'abort', result: step.result } : { kind: 'none' }
      if (step.outcome === 'ok' && !isUpwardJump(step.resolved.stream)) {
        return { kind: 'candidate', resolved: step.resolved, quality: attemptQuality, disableDolby: true, excludeFormat: failedStream.inputContainer }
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
        .sort((a, b) => Number(Boolean(a.videoCodec)) - Number(Boolean(b.videoCodec))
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

  async switchQuality(role: StreamId, quality: string): Promise<ResolveResult> {
    const activeSlot = this.activeSlots.get(role)
    const selected = activeSlot?.selection ?? this.pendingAttempts.get(role)?.selection
    const option = selected?.stream.qualities?.find(item => item.id === quality)
    if (!selected || !option) {
      return { ok: false, failure: { code: 'unsupported-url', message: '该片源没有此画质', hint: '请重新载入片源' } }
    }
    const platform = selected.stream.platform
    if (selected.stream.quality === quality || (platform !== 'huya' && platform !== 'bilibili')) {
      const diagnostic = platform === 'youtube' ? this.deps.diagnostics?.begin(role) : undefined
      try {
        const result = stripInternalFailure(await this.resolveAttempt(
          selected.input, selected.platform, role, quality, selected.preferAdaptive, selected.direct, selected.stream.sourceRoom, diagnostic,
          { preserveActive: true, reuseYoutubeCache: platform === 'youtube' },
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
      },
    )
    const generation = this.latestGenerations.get(role)
    const result = await pending
    if (result.ok || generation !== this.latestGenerations.get(role) || this.disposed) return stripInternalFailure(result)

    // Never treat room-page/API WAF 403 or resolve failures as quality refusal, and never rebuild a live buffer for them.
    if (result.failure.source === 'page' || result.failure.stage === 'resolve') {
      return stripInternalFailure(result)
    }

    const mediaDenied = isMediaAuthDeniedFailure(result.failure)
    const canRecover = (platform === 'huya' && (mediaDenied || option.videoCodec === 'hevc')) || platform === 'bilibili'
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
        { allowHuyaAuthFallback: false, allowBilibiliCodecFallback: true },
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
    let fallbackCandidates = orderHuyaFallbackQualities(refreshedQualities, triedHuya, false)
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
          fallbackCandidates = orderHuyaFallbackQualities(fallback.failure.availableQualities, triedHuya, false)
        }
        continue
      }
      return stripInternalFailure(result)
    }
    return stripInternalFailure(result)
  }

  async stop(role: StreamId): Promise<void> {
    if (!isStreamId(role)) return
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
  login: AcquisitionService['login'] = (platform) => this.deps.logins.login(platform)
  loginStatus: AcquisitionService['loginStatus'] = () => this.deps.logins.loginStatus()
  logout: AcquisitionService['logout'] = (platform) => this.deps.logins.logout(platform)

  dispose(): void {
    this.disposed = true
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
    const active = this.activeSlots.get(raw.role)
    if (active && (!raw.generation || !active.bufferRouteGeneration || raw.generation === active.bufferRouteGeneration)) {
      if (raw.state === 'failed' || raw.state === 'stopped') active.healthy = false
      else if (raw.state === 'buffering' || raw.state === 'ready' || raw.state === 'reconnecting' || raw.state === 'stalled') active.healthy = true
      if (raw.state !== 'stopped') {
        return { ...raw, stream: bufferStreamMetadata(active.publicStream) }
      }
    }
    return { ...raw }
  }

  private emitSubscriberState(state: BufferState): void {
    const serialized = JSON.stringify(state)
    if (this.lastEmittedStates.get(state.role) === serialized) return
    this.lastEmittedStates.set(state.role, serialized)
    for (const listener of this.subscribers) {
      try { listener(structuredClone(state)) } catch { /* Isolate observers. */ }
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

  async restart(role: StreamId): Promise<ResolveResult> {
    const selected = this.activeSlots.get(role)?.selection
    if (!selected) return refusal('播放会话尚未就绪')
    return this.resolve(selected.input, selected.platform, role, selected.quality, selected.preferAdaptive, selected.direct, selected.stream.sourceRoom)
  }

  private cacheYouTubeMetadata(role: StreamId, channel: string, info: unknown, networkKey: string): void {
    if (!/^[A-Za-z0-9_-]{11}$/.test(channel)) return
    this.youtubeCache.set(role, { channel, info, expiresAt: Date.now() + YOUTUBE_SWITCH_CACHE_TTL_MS, networkKey })
  }

  private async resolveInput(
    input: string,
    platform?: PlatformKind,
    quality?: string,
    preferAdaptive = false,
    hlsOnly = false,
    confirmedRoom?: string,
    network: NetworkContext = networkContext(detectPlatform(input, platform)),
    diagnostic?: DiagnosticAttemptSink,
    direct?: DirectStreamOptions,
    lineAttempt = 0,
    extra: {
      disableDolby?: boolean
      excludeFormats?: ReadonlySet<'fmp4' | 'ts' | 'flv'>
      excludeEndpoints?: ReadonlySet<string>
      youtubeMetadata?: { info?: unknown; onInfo?: (info: unknown) => void }
    } = {},
  ): Promise<ResolveResult> {
    const resolver = createResolverDeps(this.deps.proxy, (url) => url, this.deps.fetchImpl, network)
    const detected = detectPlatform(input, platform)
    const result = await resolveStream(input, {
      ...resolver, quality, preferAdaptive, hlsOnly,
      ...(lineAttempt > 0 ? { lineAttempt } : {}),
      ...(extra.disableDolby ? { disableDolby: true } : {}),
      ...(extra.excludeFormats?.size ? { excludeFormats: extra.excludeFormats } : {}),
      ...(extra.excludeEndpoints?.size ? { excludeEndpoints: extra.excludeEndpoints } : {}),
      ...(direct?.headers ? { directHeaders: direct.headers } : {}),
      ...(direct?.label ? { directLabel: direct.label } : {}),
      resolveDouyuRoom: this.deps.resolveDouyuRoom ?? createDouyuRoomResolver(this.deps.proxy, this.deps.fetchImpl, this.deps.dns, network).resolve,
      ...(confirmedRoom ? { douyuRoomIdentity: { room: confirmedRoom, inputRoom: confirmedRoom } } : {}),
      runYtDlp: async url => {
        if (extra.youtubeMetadata?.info !== undefined) return extra.youtubeMetadata.info
        const info = await (diagnostic ? this.deps.runYtDlp(url, !hlsOnly, network, event => diagnostic.record(event)) : this.deps.runYtDlp(url, !hlsOnly, network))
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
    if (!result.ok) {
      const availableQualities = result.failure.availableQualities
      const sanitized = sanitizedFailure(result)
      if (!sanitized.ok && availableQualities) {
        return { ok: false, failure: { ...sanitized.failure, availableQualities } }
      }
      return sanitized
    }
    if (network.media && result.stream.platform === 'direct') {
      if (!/\.(?:m3u8?|mp4|m4v|m4s|webm|ogv|mov|mkv|flv|xs|ts|m2ts|aac)$/i.test(new URL(result.stream.url).pathname)) {
        result.stream.kind = await probeMediaKind(result.stream.url, result.stream.headers, this.deps.proxy, network, this.deps.fetchImpl)
      }
      if (result.stream.kind === 'hls') {
        result.stream = await inspectDirectHlsStream(result.stream, quality, this.deps.proxy, network, this.deps.fetchImpl)
      }
    }
    // Actual media connections own DNS and route validation; do not resolve the same target here.
    for (const raw of [result.stream.url, ...(result.stream.audioUrl ? [result.stream.audioUrl] : [])]) {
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
  ) {
    let cancel = () => {}
    let active = false
    let onState: (state: BufferState) => void = () => {}
    const promise = new Promise<BufferState | undefined>((resolve, reject) => {
      let settled = false
      let release = () => {}
      const finish = (outcome: () => void) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        release()
        outcome()
      }
      // Playback owns the wait budget; non-playback callers retain legacy defaults.
      const timeoutMs = this.deps.readyTimeoutMs ?? startupTimeoutMs ?? (adaptive ? 480_000 : 60_000)
      const timer = timeoutMs > 0
        ? setTimeout(() => finish(() => reject(new StreamFailureError({ stage: 'playback-not-ready', code: 'first-video-timeout', message: '等待直播画面超时，请重试' }))), timeoutMs)
        : undefined
      onState = (state: BufferState) => {
        if (!active || state.role !== role) return
        if (generation !== this.latestGenerations.get(role) || this.disposed) {
          finish(() => reject(new Error('片源已替换')))
          return
        }
        if (state.state === 'failed') {
          const failure = state.failure
            ? (state.failure.stage === 'http' && !state.failure.source ? { ...state.failure, source: 'media' as const } : state.failure)
            : { stage: 'playback-not-ready' as const, code: state.reason ?? 'buffer-failed', message: '无法获取直播画面，请重试' }
          finish(() => reject(new StreamFailureError(failure)))
        } else if ((state.state === 'buffering' || state.state === 'ready') && (state.hasVideo === true || state.audioOnly === true)
          && (state.completeSegments ?? 0) > 0 && (minBufferSeconds > 0 ? state.seconds >= minBufferSeconds : state.seconds > 0)) {
          finish(() => resolve({ ...state }))
        }
      }
      if (subscribeBuffer) {
        release = this.deps.buffer.subscribe(onState)
      }
      cancel = () => finish(() => resolve(undefined))
    })
    // start() / stage() itself can fail before the caller reaches its await.
    void promise.catch(() => {})
    return { promise, cancel, activate: () => { active = true }, onState }
  }
}

function bufferStreamMetadata(stream: ResolvedStream): BufferStreamMetadata {
  return {
    ...(stream.quality !== undefined ? { quality: stream.quality } : {}),
    ...(stream.videoCodec ? { videoCodec: stream.videoCodec } : {}),
    ...(stream.audioCodec ? { audioCodec: stream.audioCodec } : {}),
    ...(stream.qualities ? { qualities: structuredClone(stream.qualities) } : {}),
    ...(stream.bufferGeneration !== undefined ? { bufferGeneration: stream.bufferGeneration } : {}),
  }
}

function toPublicStream(stream: ResolvedStream, url: string, bufferGeneration: number, notes: string[]): ResolvedStream {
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

function youtubeCacheKey(network: NetworkContext): string {
  return JSON.stringify([network.media?.routing ?? 'platform', network.media?.proxyUrl ?? ''])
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

/** Map YouTube quality choices for HLS-only fallback so DASH adaptive itags are never requested as HLS. */
function youtubeHlsFallbackQuality(quality: string | undefined, qualities: ResolvedStream['qualities']): string {
  if (!quality || quality === 'auto') return '1080p'
  const matched = qualities?.find(option => option.id === quality)
  if (matched) {
    if (matched.adaptive) return matched.height && matched.height <= 1080 ? `${matched.height}p` : '1080p'
    return (matched.height ?? Infinity) <= 1080 ? quality : '1080p'
  }
  const sized = /^(\d{2,4})p(?:\d{1,3}(?:\.\d+)?)?$/i.exec(quality)
  if (sized) return Number(sized[1]) <= 1080 ? quality : '1080p'
  return '1080p'
}

function isLikelyNonAacDirectUrl(raw: string): boolean {
  try { return /\.(?:webm|opus|ogg|mp3)$/i.test(new URL(raw).pathname) }
  catch { return false }
}

function tagPageFailure(failure: StreamFailure): StreamFailure {
  return failure.stage === 'http' && !failure.source ? { ...failure, source: 'page' } : failure
}

function isMediaAuthDeniedFailure(failure: { status?: number; source?: string }): boolean {
  return (failure.status === 401 || failure.status === 403) && failure.source === 'media'
}

function isCodecRemuxFailure(failure: { code?: string; reason?: string }): boolean {
  const code = failure.reason ?? failure.code
  return code === 'media-codec-unsupported' || code === 'media-format-invalid'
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
