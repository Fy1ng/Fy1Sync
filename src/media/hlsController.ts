/**
 * Attaches a MediaDescriptor to a <video> element.
 *
 * hls.js is imported dynamically: it is the biggest dependency in the bundle and a
 * session that only plays local files or progressive MP4s never needs it. For HLS it is
 * preferred over the browser's own player wherever it can run, because level selection and
 * back-buffer control are both features this tool ships; native playback is the fallback for
 * browsers without Media Source Extensions. See `attachMedia` for why that order matters.
 */

import type { MediaDescriptor } from '../core/types'
import { describeLevels, type QualityOption, type RawLevel } from './quality'
import { errorDetails, type ErrorDetails } from '../core/errorDetails'
import type { BufferAppendingData, HlsConfig, LevelDetails, Loader, LoaderCallbacks, LoaderConfiguration, Part, PlaylistLoaderContext } from 'hls.js'

export type AttachMode = 'native' | 'hlsjs'

export interface MediaError {
  fatal: boolean
  /** True while hls.js is actively running an in-place recovery attempt. */
  recovering?: boolean
  message: string
  /** What the user can do about it. */
  hint?: string
  detail?: ErrorDetails
}

export interface PlayingFragment {
  sn: number
  start: number
  duration: number
  cc: number
}

export interface AttachHandlers {
  onSourceAudioAppend?: (event: BufferAppendingData) => void
  onSourceAudioUnavailable?: () => void
  onPlayingContinuity?: (cc: number) => void
  onPlayingFragment?: (fragment: PlayingFragment) => void
  onPlaylist?: (start: number | null, end: number | null, segmentDuration?: number | null, partTargetDuration?: number | null) => void
  onFragment?: (phase: 'loading' | 'loaded' | 'buffered', elapsedMs: number, start: number, end: number, loadMs: number | null) => void
  onDiagnosticError?: (type: string, details: string) => void
  onLevelSwitching?: () => void
  onQualityOptions?: (options: QualityOption[]) => void
  onLevelSwitch?: (level: number, autoLevel: number) => void
  onError?: (error: MediaError) => void
  onLiveHint?: (isLive: boolean) => void
  /** Fired when HLS buffer creation / codecs / audio-track selection confirms whether an audio track is active. */
  onAudioTrackState?: (hasAudio: boolean) => void
  /** Fired right before an in-place MediaSource detach/reattach resets decoded video frames. */
  onMediaReset?: () => void
  /** Fired only after this attachment resumes usable media after a recovery. */
  onRecovered?: () => void
  /** Fired when a deliberately rewound playhead slides past the DVR window start and is paused to prevent live jump. */
  onRewindWindowExpired?: (info: { currentTime: number; windowStart: number }) => void
}

export interface MediaAttachment {
  mode: AttachMode
  /** -1 selects automatic level switching. */
  setLevel(level: number): void
  /**
   * Where live playback rejoins: hls.js's sync point, a few segments behind the newest one,
   * which is also where it starts a live stream. null for VOD and native playback.
   */
  livePosition(): number | null
  /** Resume HLS loading if it was paused by a rewind-window-expiry guard. */
  resumeLoad?(startPosition?: number): void
  /**
   * Pause HLS segment loading specifically because a split-screen tile is hidden behind
   * focus mode. Isolated from `rewindWindowExpired` so neither pause reason can clobber
   * the other. Returns true only when this call transitioned from active to hidden-paused.
   */
  pauseForHidden?(): boolean
  /**
   * Resume HLS segment loading at the live edge if (and only if) this attachment was
   * previously paused by `pauseForHidden`.
   */
  resumeFromHidden?(): boolean
  destroy(): void
}

type HlsModule = typeof import('hls.js')

let hlsModulePromise: Promise<HlsModule> | null = null
const MAX_HLS_RECOVERIES = 3
const STABLE_PLAYBACK_MS = 30_000
const RECOVERY_TIMEOUT_MS = 6_000
/** Keep Chromium's ~150 MB MSE video SourceBuffer safely below QuotaExceededError. */
const LOCAL_BACK_BUFFER_BYTES = 60 * 1024 * 1024
const REMOTE_BACK_BUFFER_BYTES = 64 * 1024 * 1024
const FORWARD_BUFFER_BYTES = 48 * 1024 * 1024
const HLS_MAX_BUFFER_SIZE_BYTES = 48 * 1000 * 1000
/** Tighter per-stream MSE ceilings for multi-stream split-screen tiles. */
const COMPACT_BACK_BUFFER_BYTES = 16 * 1024 * 1024
const COMPACT_FORWARD_BUFFER_BYTES = 16 * 1024 * 1024
const COMPACT_HLS_MAX_BUFFER_SIZE_BYTES = 24 * 1000 * 1000

export interface HlsBufferLimits {
  backBufferLength: number
  maxBufferLength: number
  maxMaxBufferLength: number
  maxBufferSize: number
  frontBufferFlushThreshold: number
  estimatedBandwidthBps: number
}

function estimateBandwidthBps(height: number, fps: number, localBuffer: boolean): number {
  if (height >= 2160) return fps >= 50 ? 40_000_000 : 24_000_000
  if (height >= 1440) return fps >= 50 ? 18_000_000 : 12_000_000
  if (height >= 1080) return fps >= 50 ? 10_000_000 : 8_000_000
  return localBuffer ? 8_000_000 : 6_000_000
}

/**
 * Bound MSE forward and back buffers by byte budget rather than fixed long durations.
 * Local `/buffer/` playback retains 180 s on disk via BufferManager, so keeping high-bitrate
 * 4K/1440p MSE windows compact avoids Chromium QuotaExceededError eviction loops while
 * preserving full seekability across the local DVR window.
 */
export function computeHlsBufferLimits(
  localBuffer: boolean,
  options: { height?: number; fps?: number; bitrateBps?: number; compact?: boolean } = {},
): HlsBufferLimits {
  const height = options.height ?? 0
  const fps = options.fps ?? 0
  const compact = Boolean(options.compact)
  const estimatedBandwidthBps = Math.max(
    estimateBandwidthBps(height, fps, localBuffer),
    options.bitrateBps && Number.isFinite(options.bitrateBps) && options.bitrateBps > 0 ? Math.round(options.bitrateBps) : 0,
  )
  const bytesPerSecond = estimatedBandwidthBps / 8
  const backBudget = compact
    ? COMPACT_BACK_BUFFER_BYTES
    : (localBuffer ? LOCAL_BACK_BUFFER_BYTES : REMOTE_BACK_BUFFER_BYTES)
  const backMin = compact ? 6 : (localBuffer ? 12 : 20)
  const backMax = compact ? 18 : (localBuffer ? 60 : 90)
  const backBufferLength = Math.max(backMin, Math.min(backMax, Math.floor(backBudget / bytesPerSecond)))

  const fwdBudget = compact ? COMPACT_FORWARD_BUFFER_BYTES : FORWARD_BUFFER_BYTES
  const fwdMin = compact ? 8 : (localBuffer ? 12 : 15)
  const fwdMax = compact ? 16 : (localBuffer ? 45 : 30)
  const maxBufferLength = Math.max(fwdMin, Math.min(fwdMax, Math.floor(fwdBudget / bytesPerSecond)))
  const maxMaxCap = compact ? 24 : 60
  const maxMaxBufferLength = Math.max(maxBufferLength, Math.min(maxMaxCap, Math.round(maxBufferLength * 1.5)))
  const frontBufferFlushThreshold = Math.max(maxMaxBufferLength + 6, compact ? 16 : 24)
  return {
    backBufferLength,
    maxBufferLength,
    maxMaxBufferLength,
    maxBufferSize: compact ? COMPACT_HLS_MAX_BUFFER_SIZE_BYTES : HLS_MAX_BUFFER_SIZE_BYTES,
    frontBufferFlushThreshold,
    estimatedBandwidthBps,
  }
}

interface AttachmentOwner {
  current(): boolean
  destroy(): void
  cancelled: Promise<null>
  cleanups: Array<() => void>
}
const owners = new WeakMap<HTMLVideoElement, AttachmentOwner>()

/** Supersession releases the previous attachment before the next one touches video. */
function ownMedia(video: HTMLVideoElement, signal?: AbortSignal): AttachmentOwner {
  let destroyed = false
  let cancel = () => {}
  const cancelled = new Promise<null>(resolve => { cancel = () => resolve(null) })
  const owner: AttachmentOwner = {
    cleanups: [],
    cancelled,
    current: () => !destroyed && owners.get(video) === owner,
    destroy: () => {
      if (destroyed) return
      destroyed = true
      cancel()
      signal?.removeEventListener('abort', owner.destroy)
      for (const cleanup of owner.cleanups.splice(0).reverse()) cleanup()
      if (owners.get(video) === owner) owners.delete(video)
    },
  }
  if (signal?.aborted) { owner.destroy(); return owner }
  owners.get(video)?.destroy()
  owners.set(video, owner)
  signal?.addEventListener('abort', owner.destroy, { once: true })
  return owner
}

function emptyAttachment(): MediaAttachment {
  return { mode: 'native', setLevel() {}, livePosition: () => null, destroy() {} }
}

/**
 * Derive a bounded recent segment duration from HLS playlist metadata so live catch-up
 * can keep at least one sealing cycle of headroom without hardcoding a single GOP length.
 */
function observedSegmentDuration(
  fragments: ReadonlyArray<{ duration?: number }>,
  targetDuration?: number,
): number | null {
  let recentMax = 0
  const start = Math.max(0, fragments.length - 6)
  for (let index = start; index < fragments.length; index += 1) {
    const duration = fragments[index]?.duration
    if (typeof duration === 'number' && Number.isFinite(duration) && duration > 0 && duration <= 30) {
      if (duration > recentMax) recentMax = duration
    }
  }
  const candidate = recentMax > 0
    ? recentMax
    : (typeof targetDuration === 'number' && Number.isFinite(targetDuration) && targetDuration > 0 ? targetDuration : null)
  if (candidate === null) return null
  return Math.max(1, Math.min(8, Math.round(candidate * 100) / 100))
}

function loadHls(): Promise<HlsModule> {
  hlsModulePromise ??= import('hls.js')
  return hlsModulePromise
}

/** Overridable for tests, which must not load the real hls.js in jsdom. */
export const hlsLoader = { load: loadHls }

export function canPlayNativeHls(video: HTMLMediaElement): boolean {
  return (
    video.canPlayType('application/vnd.apple.mpegurl') !== '' ||
    video.canPlayType('application/x-mpegURL') !== ''
  )
}

export async function attachMedia(
  video: HTMLVideoElement,
  descriptor: MediaDescriptor,
  handlers: AttachHandlers = {},
  signal?: AbortSignal,
  options: { compactBuffer?: boolean } = {},
): Promise<MediaAttachment> {
  const owner = ownMedia(video, signal)
  if (!owner.current()) return emptyAttachment()
  video.loop = descriptor.loop

  if (descriptor.kind !== 'hls') {
    const attachment = nativeAttachment(video, descriptor.url, owner, handlers)
    handlers.onLiveHint?.(false)
    return attachment
  }

  /**
   * Native HLS, used only when hls.js cannot run.
   *
   * Chromium answers `canPlayType('application/x-mpegURL')` with "maybe" and does play the
   * playlist, so probing capability first would take this path on the primary target browser
   * — and it costs two things the tool is built around. Levels are never enumerated, so the
   * 画质 dropdown that V0.1 lists as a deliverable stays permanently disabled; and there is
   * no say over eviction, while sync rewinds up to 60 s and needs `backBufferLength` to have
   * kept the data. So hls.js wins wherever MSE exists, and this covers the rest: iOS Safari,
   * where hls.js has no MSE to attach to and the platform's own player is the only option.
   */
  const attachNative = (): MediaAttachment => {
    if (!owner.current()) return emptyAttachment()
    return nativeAttachment(video, descriptor.url, owner, handlers)
  }

  let module: HlsModule
  try {
    const loaded = await Promise.race([hlsLoader.load(), owner.cancelled])
    if (!loaded) return emptyAttachment()
    module = loaded
  } catch (error) {
    if (!owner.current()) return emptyAttachment()
    // A chunk that failed to load is a broken deploy or a dropped network, not an
    // unsupported browser. Native playback may still work, so try it before giving up.
    if (canPlayNativeHls(video)) return attachNative()
    handlers.onError?.({
      fatal: true,
      message: '播放器启动失败',
      detail: errorDetails(error),
    })
    return { ...emptyAttachment(), destroy: owner.destroy }
  }

  if (!owner.current()) return emptyAttachment()
  const Hls = module.default
  if (!Hls.isSupported()) {
    if (canPlayNativeHls(video)) return attachNative()
    handlers.onError?.({
      fatal: true,
      message: '当前浏览器不支持 HLS 播放',
      hint: '请使用 Chrome、Edge 或 Firefox 的最新版本',
    })
    return { ...emptyAttachment(), destroy: owner.destroy }
  }

  const localBuffer = descriptor.url.startsWith('app://app/buffer/') || descriptor.url.startsWith('/buffer/')
  const selectedQuality = descriptor.sourceQualities?.find(option => option.id === descriptor.sourceQuality)
  let observedHeight = selectedQuality?.height ?? 0
  const initialFps = selectedQuality?.fps ?? 0
  let observedBitrateBps = 0
  const compactBuffer = Boolean(options.compactBuffer)
  const initialLimits = computeHlsBufferLimits(localBuffer, { height: observedHeight, fps: initialFps, compact: compactBuffer })
  const localPlaylistLoader = localBuffer ? class implements Loader<PlaylistLoaderContext> {
    private readonly inner: Loader<PlaylistLoaderContext>
    constructor(config: HlsConfig) {
      // Wrap the instance's transport so loader overrides also handle local playlists.
      this.inner = new (config.loader ?? Hls.DefaultConfig.pLoader ?? Hls.DefaultConfig.loader)(config) as Loader<PlaylistLoaderContext>
    }
    get stats() { return this.inner.stats }
    get context() { return this.inner.context }
    destroy(): void { this.inner.destroy() }
    abort(): void { this.inner.abort() }
    getCacheAge(): number | null { return this.inner.getCacheAge?.() ?? null }
    getResponseHeader(name: string): string | null { return this.inner.getResponseHeader?.(name) ?? null }
    load(context: PlaylistLoaderContext, config: LoaderConfiguration, callbacks: LoaderCallbacks<PlaylistLoaderContext>): void {
      this.inner.load(context, config, { ...callbacks, onSuccess: (response, stats, loaded, networkDetails) => {
        // A tiny local master keeps hls.js out of its direct-media startup path,
        // which schedules the first refresh twice in 1.6. Use a realistic bandwidth so
        // hls.js's maxBufferSize / levelBitrate calculation stays byte-bounded.
        if (loaded.type === 'manifest' && typeof response.data === 'string'
          && /^#EXTINF:/m.test(response.data) && !/^#EXT-X-ENDLIST/m.test(response.data)) {
          callbacks.onSuccess({
            ...response,
            data: `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=${initialLimits.estimatedBandwidthBps}\n${loaded.url}\n`,
          }, stats, loaded, networkDetails)
        } else callbacks.onSuccess(response, stats, loaded, networkDetails)
      } })
    }
  } : undefined
  const maxRecoveries = localBuffer ? 12 : MAX_HLS_RECOVERIES
  let lowLatencyLocal = localBuffer && descriptor.lowLatency === true
  if (
    localBuffer
    && descriptor.lowLatency === undefined
    && typeof fetch === 'function'
    && video.ownerDocument?.defaultView?.location?.protocol === 'app:'
  ) {
    // In real Electron `app://` windows (e.g. popout/PiP/direct `/buffer/` loads) where `descriptor.lowLatency`
    // was not pre-populated, do a fast non-blocking in-RAM HEAD check for the LL-HLS capability header.
    const probeController = new AbortController()
    const onParentAbort = () => probeController.abort()
    if (signal?.aborted) probeController.abort()
    signal?.addEventListener('abort', onParentAbort, { once: true })
    let probeTimer: ReturnType<typeof setTimeout> | null = null
    try {
      const probe = fetch(descriptor.url, { method: 'HEAD', cache: 'no-store', signal: probeController.signal })
        .then(res => res.headers.get('x-fy1-llhls') === '1')
        .catch(() => false)
      const timeout = new Promise<boolean>(resolve => {
        probeTimer = setTimeout(() => {
          probeController.abort()
          resolve(false)
        }, 300)
      })
      const detected = await Promise.race([probe, timeout, owner.cancelled.then(() => false)])
      if (!owner.current()) return emptyAttachment()
      lowLatencyLocal = detected === true
    } catch {
      lowLatencyLocal = false
    } finally {
      if (probeTimer !== null) clearTimeout(probeTimer)
      probeController.abort()
      signal?.removeEventListener('abort', onParentAbort)
    }
  }
  const hls = new Hls({
    ...(localPlaylistLoader ? { pLoader: localPlaylistLoader } : {}),
    // In experimental LL-HLS mode, omit both liveSyncDurationCount and liveMaxLatencyDurationCount
    // (hls.js 1.6 validates them as a pair and otherwise overrides playlist PART-HOLD-BACK).
    // Default liveMaxLatencyDurationCount stays Infinity and maxLiveSyncPlaybackRate stays 1,
    // so deliberately rewound playback never auto-catches up or alters playbackRate.
    lowLatencyMode: lowLatencyLocal,
    backBufferLength: initialLimits.backBufferLength,
    ...(lowLatencyLocal
      ? {}
      : {
          liveSyncDurationCount: localBuffer ? 1.65 : 2,
          liveMaxLatencyDurationCount: Infinity,
        }),
    maxLiveSyncPlaybackRate: 1,
    maxBufferLength: initialLimits.maxBufferLength,
    maxMaxBufferLength: initialLimits.maxMaxBufferLength,
    maxBufferSize: initialLimits.maxBufferSize,
    frontBufferFlushThreshold: initialLimits.frontBufferFlushThreshold,
    enableWorker: true,
  })
  if (handlers.onSourceAudioAppend) {
    if (Hls.Events.BUFFER_APPENDING) {
      hls.on(Hls.Events.BUFFER_APPENDING, (_event, data) => {
        if (owner.current() && data.type !== 'video') handlers.onSourceAudioAppend?.(data)
      })
    }
    if (Hls.Events.BUFFER_CODECS) {
      hls.on(Hls.Events.BUFFER_CODECS, (_event, tracks) => {
        if (owner.current() && !tracks.audio && !tracks.audiovideo && !hls.allAudioTracks?.length) handlers.onSourceAudioUnavailable?.()
      })
    }
  }
  owner.cleanups.push(() => hls.destroy())
  const tightenBufferLimits = (height: number, bitrateBps: number): void => {
    const config = hls.config
    if (!config) return
    const target = computeHlsBufferLimits(localBuffer, { height, fps: initialFps, bitrateBps, compact: compactBuffer })
    if (target.backBufferLength < config.backBufferLength) config.backBufferLength = target.backBufferLength
    if (target.maxBufferLength < config.maxBufferLength) config.maxBufferLength = target.maxBufferLength
    if (target.maxMaxBufferLength < config.maxMaxBufferLength) config.maxMaxBufferLength = target.maxMaxBufferLength
    if (target.frontBufferFlushThreshold < config.frontBufferFlushThreshold) {
      config.frontBufferFlushThreshold = target.frontBufferFlushThreshold
    }
  }
  const onVideoGeometry = () => {
    if (!owner.current()) return
    const height = video.videoHeight
    if (height > observedHeight) {
      observedHeight = height
      tightenBufferLimits(observedHeight, observedBitrateBps)
    }
  }
  let recovering = false
  let recoveryTimedOut = false
  let hadNonFatalError = false
  let resumeAfterRecovery = false
  let recoveries = 0
  let stableSince: number | null = null
  let lastProgressTime = Number.NaN
  let recoveryTimer: ReturnType<typeof setTimeout> | null = null
  let lastRecoveryError: MediaError | null = null
  const clearRecoveryTimer = () => {
    if (recoveryTimer !== null) {
      clearTimeout(recoveryTimer)
      recoveryTimer = null
    }
  }
  const notifyRecovered = () => {
    if (!recovering && !recoveryTimedOut && !hadNonFatalError) return
    const wasRecovering = recovering
    recovering = false
    recoveryTimedOut = false
    hadNonFatalError = false
    clearRecoveryTimer()
    lastRecoveryError = null
    const shouldResume = wasRecovering && resumeAfterRecovery
    resumeAfterRecovery = false
    if (shouldResume && video.paused && !video.ended) {
      void video.play().catch(() => {})
    }
    handlers.onRecovered?.()
  }
  const onReady = () => {
    if (!owner.current() || video.error || video.readyState < video.HAVE_FUTURE_DATA) return
    notifyRecovered()
  }
  const resetStability = () => { stableSince = null; lastProgressTime = Number.NaN }
  const onProgress = () => {
    if (!owner.current() || recovering || video.error || video.paused || video.seeking
      || video.readyState < video.HAVE_FUTURE_DATA) { resetStability(); return }
    if ((hadNonFatalError || recoveryTimedOut) && Number.isFinite(video.currentTime) && Number.isFinite(lastProgressTime) && video.currentTime > lastProgressTime) {
      notifyRecovered()
    }
    if (!Number.isFinite(video.currentTime) || video.currentTime <= lastProgressTime) stableSince = null
    lastProgressTime = video.currentTime
    stableSince ??= performance.now()
    if (performance.now() - stableSince >= STABLE_PLAYBACK_MS) recoveries = 0
  }
  for (const event of ['canplay', 'playing']) video.addEventListener(event, onReady)
  for (const event of ['loadedmetadata', 'resize']) video.addEventListener(event, onVideoGeometry)
  video.addEventListener('timeupdate', onProgress)
  for (const event of ['waiting', 'stalled', 'pause', 'seeking']) video.addEventListener(event, resetStability)
  owner.cleanups.push(() => {
    clearRecoveryTimer()
    for (const event of ['canplay', 'playing']) video.removeEventListener(event, onReady)
    for (const event of ['loadedmetadata', 'resize']) video.removeEventListener(event, onVideoGeometry)
    video.removeEventListener('timeupdate', onProgress)
    for (const event of ['waiting', 'stalled', 'pause', 'seeking']) video.removeEventListener(event, resetStability)
  })

  hls.on(Hls.Events.MANIFEST_PARSED, () => {
    if (!owner.current()) return
    handlers.onQualityOptions?.(describeLevels(hls.levels as unknown as RawLevel[]))
  })
  let hasAudioBuffer: boolean | null = null
  let mainStreamHasAudio: boolean | null = null
  let externalAudioCodecSeen = false
  let sawAudioTracksList = false
  let selectedTrackMode: 'none' | 'main' | 'external' | null = null
  let lastSelectedTrackKey: string | null = null
  let switchedFromExternalToMain = false
  const isMainStreamTrack = (track: unknown): boolean => {
    if (!track || typeof track !== 'object') return false
    const url = (track as { url?: unknown }).url
    return typeof url === 'string' && url.trim() === ''
  }
  const trackIdentityKey = (fallbackId: number, track: unknown): string => {
    const obj = track && typeof track === 'object' ? track as { id?: unknown; groupId?: unknown; url?: unknown } : null
    const id = obj?.id !== undefined ? String(obj.id) : String(fallbackId)
    const groupId = typeof obj?.groupId === 'string' ? obj.groupId : ''
    const url = typeof obj?.url === 'string' ? obj.url.trim() : ''
    return `${groupId}:${id}:${url}`
  }
  const invalidateDecodedAudioState = () => {
    const hadEvidence = hasAudioBuffer !== null || mainStreamHasAudio !== null || externalAudioCodecSeen
    hasAudioBuffer = null
    mainStreamHasAudio = null
    externalAudioCodecSeen = false
    if (hadEvidence) {
      if (selectedTrackMode === 'main') switchedFromExternalToMain = true
      handlers.onAudioTrackState?.(false)
    }
  }
  const emitAudioTrackState = () => {
    if (!owner.current()) return
    if (selectedTrackMode === 'none') {
      const tracks = (hls as { audioTracks?: unknown[] }).audioTracks
      const hasTracksNow = Array.isArray(tracks) && tracks.length > 0
      if (hasTracksNow || mainStreamHasAudio !== true) {
        handlers.onAudioTrackState?.(false)
        return
      }
    }
    if (selectedTrackMode === 'main') {
      // Main-stream track (`url: ''`): audio depends strictly on the main init segment, NEVER stale external buffers.
      if (mainStreamHasAudio !== null) {
        handlers.onAudioTrackState?.(mainStreamHasAudio)
      } else if (switchedFromExternalToMain) {
        handlers.onAudioTrackState?.(false)
      } else if (hasAudioBuffer !== null) {
        handlers.onAudioTrackState?.(hasAudioBuffer)
      }
      return
    }
    if (selectedTrackMode === 'external') {
      // External audio track: require fresh external audio codec confirmation (or audio buffer on initial start).
      handlers.onAudioTrackState?.(externalAudioCodecSeen)
      return
    }
    if (mainStreamHasAudio !== null) {
      handlers.onAudioTrackState?.(mainStreamHasAudio)
      return
    }
    if (hasAudioBuffer !== null) {
      handlers.onAudioTrackState?.(hasAudioBuffer)
    }
  }
  if (Hls.Events.BUFFER_RESET) {
    hls.on(Hls.Events.BUFFER_RESET, () => {
      if (!owner.current()) return
      invalidateDecodedAudioState()
    })
  }
  if (Hls.Events.BUFFER_CREATED) {
    hls.on(Hls.Events.BUFFER_CREATED, (_event, data) => {
      if (!owner.current()) return
      hasAudioBuffer = Boolean(data.tracks?.audio || data.tracks?.audiovideo)
      emitAudioTrackState()
    })
  }
  if (Hls.Events.BUFFER_CODECS) {
    hls.on(Hls.Events.BUFFER_CODECS, (_event, data) => {
      if (!owner.current()) return
      // Top-level fields describe the NEW init segment; `data.tracks` can retain historical audio buffers from earlier segments.
      const hasTopVideo = Boolean(data.video)
      const hasTopAudio = Boolean(data.audio)
      const hasTopAudioVideo = Boolean(data.audiovideo)
      if (hasTopAudioVideo || (hasTopVideo && hasTopAudio)) {
        mainStreamHasAudio = true
        switchedFromExternalToMain = false
        hasAudioBuffer = true
      } else if (hasTopVideo) {
        mainStreamHasAudio = false
      } else if (hasTopAudio) {
        externalAudioCodecSeen = true
        if (selectedTrackMode !== 'main') hasAudioBuffer = true
      } else if (data.tracks) {
        hasAudioBuffer = Boolean(data.tracks.audio || data.tracks.audiovideo)
      }
      emitAudioTrackState()
    })
  }
  const syncAudioTrackSelection = (data?: { audioTracks?: unknown[]; id?: number; groupId?: string; url?: string }) => {
    if (!owner.current()) return
    const tracks = Array.isArray(data?.audioTracks)
      ? data.audioTracks
      : (hls as { audioTracks?: unknown[] }).audioTracks
    const hlsSelected = (hls as { audioTrack?: number }).audioTrack
    const selected = typeof data?.id === 'number' ? data.id : hlsSelected
    const prevMode = selectedTrackMode
    const prevKey = lastSelectedTrackKey
    if (data && data.url !== undefined) {
      // Explicit AUDIO_TRACK_SWITCHING/SWITCHED payload carries the authoritative target track directly.
      sawAudioTracksList = true
      const nextKey = trackIdentityKey(selected ?? 0, data)
      const trackChanged = prevKey !== null && prevKey !== nextKey
      lastSelectedTrackKey = nextKey
      if (isMainStreamTrack(data)) {
        selectedTrackMode = 'main'
        externalAudioCodecSeen = false
        if (prevMode === 'external' || trackChanged) {
          switchedFromExternalToMain = true
          mainStreamHasAudio = null
          hasAudioBuffer = null
        } else if (prevMode === 'none') {
          // Entering `'none'` already wiped prior codec evidence; preserve any fresh main
          // `BUFFER_CODECS` emitted during startup between `AUDIO_TRACKS_UPDATED` and selection.
          switchedFromExternalToMain = mainStreamHasAudio === null
        }
      } else {
        selectedTrackMode = 'external'
        switchedFromExternalToMain = false
        if (prevMode === 'main' || trackChanged) {
          mainStreamHasAudio = null
          externalAudioCodecSeen = false
          hasAudioBuffer = null
        }
      }
    } else if (Array.isArray(tracks) && tracks.length > 0) {
      sawAudioTracksList = true
      const validIndex = typeof selected === 'number' && selected >= 0 && selected < tracks.length
      if (!validIndex) {
        selectedTrackMode = 'none'
        lastSelectedTrackKey = null
        mainStreamHasAudio = null
        externalAudioCodecSeen = false
        hasAudioBuffer = null
        switchedFromExternalToMain = false
      } else {
        const activeTrack = tracks[selected]
        const nextKey = trackIdentityKey(selected, activeTrack)
        const trackChanged = prevKey !== null && prevKey !== nextKey
        lastSelectedTrackKey = nextKey
        if (isMainStreamTrack(activeTrack)) {
          selectedTrackMode = 'main'
          externalAudioCodecSeen = false
          if (prevMode === 'external' || trackChanged) {
            switchedFromExternalToMain = true
            // Invalidate any stale main/external audio evidence until the new track's init segment confirms audio.
            mainStreamHasAudio = null
            hasAudioBuffer = null
          } else if (prevMode === 'none') {
            switchedFromExternalToMain = mainStreamHasAudio === null
          }
        } else {
          selectedTrackMode = 'external'
          switchedFromExternalToMain = false
          if (prevMode === 'main' || trackChanged) {
            mainStreamHasAudio = null
            externalAudioCodecSeen = false
            hasAudioBuffer = null
          }
        }
      }
    } else {
      externalAudioCodecSeen = false
      lastSelectedTrackKey = null
      switchedFromExternalToMain = false
      if (sawAudioTracksList) {
        mainStreamHasAudio = null
        hasAudioBuffer = null
        selectedTrackMode = 'none'
      } else {
        selectedTrackMode = null
      }
    }
    emitAudioTrackState()
  }
  if (Hls.Events.AUDIO_TRACKS_UPDATED) {
    hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, (_event, data) => syncAudioTrackSelection(data as { audioTracks?: unknown[] }))
  }
  if (Hls.Events.AUDIO_TRACK_SWITCHING) {
    hls.on(Hls.Events.AUDIO_TRACK_SWITCHING, (_event, data) => syncAudioTrackSelection(data as { id?: number; url?: string }))
  }
  if (Hls.Events.AUDIO_TRACK_SWITCHED) {
    hls.on(Hls.Events.AUDIO_TRACK_SWITCHED, (_event, data) => syncAudioTrackSelection(data as { id?: number; url?: string }))
  }
  let currentPlayingFragment: PlayingFragment | null = null
  let rewindWindowExpired = false
  let hiddenPaused = false
  let resumingFromHidden = false
  let enteredLiveWindow = false
  let rewindExpiredWindowStart: number | null = null
  let lastKnownWindowStart: number | null = null
  let lastKnownWindowEnd: number | null = null
  const resumeExpiredLoad = (startPosition?: number): void => {
    if (!owner.current() || !rewindWindowExpired) return
    rewindWindowExpired = false
    rewindExpiredWindowStart = null
    const target = typeof startPosition === 'number' && Number.isFinite(startPosition)
      ? startPosition
      : (Number.isFinite(video.currentTime) ? video.currentTime : -1)
    // If the user explicitly catches up near/beyond the stale window end, reload at the live edge (-1);
    // otherwise resume loading from the explicit target position inside the window.
    const loadFrom = lastKnownWindowEnd !== null && target >= lastKnownWindowEnd - 3 ? -1 : target
    hls.startLoad(loadFrom)
    handlers.onRecovered?.()
  }
  const onSeekingWhileExpired = (): void => {
    if (!owner.current() || !rewindWindowExpired) return
    if (lastKnownWindowStart !== null && Number.isFinite(video.currentTime) && video.currentTime < lastKnownWindowStart - 0.25) {
      return
    }
    resumeExpiredLoad(video.currentTime)
  }
  video.addEventListener('seeking', onSeekingWhileExpired)
  owner.cleanups.push(() => video.removeEventListener('seeking', onSeekingWhileExpired))

  const tryTriggerRewindWindowExpiry = (details: Partial<LevelDetails>): boolean => {
    const fragments = details.fragments ?? []
    const first = fragments[0]
    const last = fragments.at(-1)
    const windowStart = typeof details.fragmentStart === 'number' && Number.isFinite(details.fragmentStart)
      ? details.fragmentStart
      : first?.start
    const computedEnd = typeof details.edge === 'number' && Number.isFinite(details.edge)
      ? details.edge
      : (last ? last.start + last.duration : null)
    if (windowStart !== undefined) lastKnownWindowStart = windowStart
    if (computedEnd !== null) lastKnownWindowEnd = computedEnd
    if (
      details.live
      && windowStart !== undefined
      && computedEnd !== null
      && Number.isFinite(video.currentTime)
      && video.currentTime >= windowStart - 0.5
      && video.currentTime <= computedEnd + 1
    ) {
      enteredLiveWindow = true
    }
    if (
      resumingFromHidden
      && details.live
      && windowStart !== undefined
      && computedEnd !== null
      && Number.isFinite(video.currentTime)
      && video.currentTime >= windowStart
      && video.currentTime <= computedEnd + 1
    ) {
      resumingFromHidden = false
    }
    // While resuming from an automatic focus-hidden pause, the playhead may temporarily
    // sit at the pre-hide timestamp until hls.js / returnToLive snaps it into the new live
    // window. Never misclassify that stale pre-hide playhead as a user rewind expiry.
    if (resumingFromHidden) {
      return false
    }
    // Guard deliberately rewound or paused playback BEFORE hls.js StreamController.synchronizeToLiveEdge()
    // can overwrite video.currentTime to liveSyncPosition when the playhead slides past the DVR window start.
    // Note: hls.js's synchronizeToLiveEdge does not check video.paused, so this guard must cover both
    // active playback and paused states whenever readyState < HAVE_ENOUGH_DATA.
    if (
      details.live
      && windowStart !== undefined
      && computedEnd !== null
      && Number.isFinite(video.currentTime)
      && !video.seeking
      && video.readyState > 0
      && video.readyState < video.HAVE_ENOUGH_DATA
      && (enteredLiveWindow || video.currentTime > 0.5)
      && computedEnd - video.currentTime > 6
      && windowStart > video.currentTime + 0.25
    ) {
      const alreadyExpired = rewindWindowExpired
      rewindWindowExpired = true
      if (!video.paused) video.pause()
      if (!alreadyExpired) hls.stopLoad()
      if (rewindExpiredWindowStart === null || Math.abs(windowStart - rewindExpiredWindowStart) > 0.5) {
        rewindExpiredWindowStart = windowStart
        handlers.onRewindWindowExpired?.({ currentTime: video.currentTime, windowStart })
      }
      return true
    }
    if (windowStart !== undefined && Number.isFinite(video.currentTime) && video.currentTime >= windowStart) {
      rewindExpiredWindowStart = null
    }
    return false
  }

  // Intercept hls.js's internal StreamController.synchronizeToLiveEdge() because hls.js registers its own
  // LEVEL_LOADED handler during `new Hls(...)` before our listeners run, and synchronizeToLiveEdge() can
  // snap media.currentTime to liveSyncPosition even while video.paused === true.
  const streamController = (hls as unknown as {
    streamController?: { synchronizeToLiveEdge?: (details: LevelDetails) => void }
  }).streamController
  if (streamController && typeof streamController.synchronizeToLiveEdge === 'function') {
    const origSynchronizeToLiveEdge = streamController.synchronizeToLiveEdge.bind(streamController)
    streamController.synchronizeToLiveEdge = (levelDetails: LevelDetails) => {
      if (!owner.current()) return
      if (rewindWindowExpired || tryTriggerRewindWindowExpiry(levelDetails)) return
      origSynchronizeToLiveEdge(levelDetails)
    }
  }

  hls.on(Hls.Events.LEVEL_LOADED, (_event, data) => {
    if (!owner.current()) return
    const details = data.details as Partial<LevelDetails>
    handlers.onLiveHint?.(Boolean(details.live))
    const fragments = details.fragments ?? []
    const first = fragments[0]
    const last = fragments.at(-1)
    const computedEnd = typeof details.edge === 'number' && Number.isFinite(details.edge)
      ? details.edge
      : (last ? last.start + last.duration : null)
    const partTarget = lowLatencyLocal
      && typeof details.partTarget === 'number'
      && Number.isFinite(details.partTarget)
      && details.partTarget > 0
      ? Math.round(details.partTarget * 1000) / 1000
      : null

    // Fallback check for environments/mocks without an exposed streamController wrapper.
    tryTriggerRewindWindowExpiry(details)

    // Keep the active parent fragment's duration up to date as additional LL-HLS parts arrive
    // for the same SN, so CastPlaybackAnchor never sees a stale truncated 0.5 s duration.
    if (currentPlayingFragment) {
      let updatedDuration = currentPlayingFragment.duration
      const matchedFrag = fragments.find(f => f.sn === currentPlayingFragment!.sn && f.cc === currentPlayingFragment!.cc)
      if (matchedFrag && Number.isFinite(matchedFrag.duration) && matchedFrag.duration > updatedDuration) {
        updatedDuration = matchedFrag.duration
      }
      const partList = details.partList as Part[] | null | undefined
      if (Array.isArray(partList) && partList.length > 0) {
        let partSum = 0
        for (const part of partList) {
          const parent = part.fragment
          if (parent && parent.sn === currentPlayingFragment.sn && parent.cc === currentPlayingFragment.cc) {
            if (typeof part.duration === 'number' && Number.isFinite(part.duration) && part.duration > 0) {
              partSum += part.duration
            }
            if (typeof parent.duration === 'number' && Number.isFinite(parent.duration) && parent.duration > updatedDuration) {
              updatedDuration = parent.duration
            }
          }
        }
        if (partSum > updatedDuration) updatedDuration = partSum
      }
      if (updatedDuration > currentPlayingFragment.duration + 1e-4) {
        currentPlayingFragment = { ...currentPlayingFragment, duration: updatedDuration }
        handlers.onPlayingFragment?.(currentPlayingFragment)
      }
    }

    handlers.onPlaylist?.(
      first?.start ?? null,
      computedEnd,
      observedSegmentDuration(fragments, details.targetduration),
      partTarget,
    )
  })
  hls.on(Hls.Events.FRAG_CHANGED, (_event, data) => {
    if (!owner.current()) return
    if (Number.isFinite(data.frag.cc)) handlers.onPlayingContinuity?.(data.frag.cc)
    if (
      typeof data.frag.sn === 'number'
      && Number.isFinite(data.frag.sn)
      && Number.isFinite(data.frag.start)
      && Number.isFinite(data.frag.duration)
      && data.frag.duration > 0
      && Number.isFinite(data.frag.cc)
    ) {
      currentPlayingFragment = {
        sn: data.frag.sn,
        start: data.frag.start,
        duration: data.frag.duration,
        cc: data.frag.cc,
      }
      handlers.onPlayingFragment?.(currentPlayingFragment)
    }
  })
  hls.on(Hls.Events.LEVEL_SWITCHING, () => {
    if (owner.current()) handlers.onLevelSwitching?.()
  })
  let fragmentStart: number | null = null
  let fragmentLoadMs: number | null = null
  let fragmentKey = ''
  const fragmentPhase = (phase: 'loading' | 'loaded' | 'buffered', frag: {
    type: string; cc: number; sn: number | 'initSegment'; level: number; start: number; duration: number
  }) => {
    if (!owner.current() || frag.type !== 'main') return
    const key = `${frag.cc}:${frag.level}:${frag.sn}`
    if (phase !== 'loading' && key !== fragmentKey) return
    fragmentKey = key
    if (phase === 'loading') { fragmentStart = performance.now(); fragmentLoadMs = null }
    if (phase === 'loaded') fragmentLoadMs = fragmentStart === null ? null : Math.max(0, performance.now() - fragmentStart)
    // Loading and append wait have separate clocks; a slow fetch is not a slow append.
    const elapsedMs = phase === 'buffered' && fragmentStart !== null ? Math.max(0, performance.now() - fragmentStart) : 0
    handlers.onFragment?.(phase, elapsedMs, frag.start, frag.start + frag.duration, fragmentLoadMs)
  }
  hls.on(Hls.Events.FRAG_LOADING, (_event, data) => fragmentPhase('loading', data.frag))
  hls.on(Hls.Events.FRAG_LOADED, (_event, data) => {
    fragmentPhase('loaded', data.frag)
    if (!owner.current() || data.frag.type !== 'main' || data.frag.sn === 'initSegment') return
    const bytes = data.payload?.byteLength ?? 0
    // In LL-HLS mode, a partial segment payload carries only the part's duration, not the parent
    // fragment's full GOP duration. Using part.duration prevents underestimating 4K bitrates.
    const partDur = (data as { part?: { duration?: number } }).part?.duration
    const duration = typeof partDur === 'number' && Number.isFinite(partDur) && partDur > 0
      ? partDur
      : data.frag.duration
    if (bytes > 0 && Number.isFinite(duration) && duration >= 0.25) {
      const sampleBps = (bytes * 8) / duration
      if (Number.isFinite(sampleBps) && sampleBps > 0 && sampleBps <= 200_000_000) {
        observedBitrateBps = observedBitrateBps > 0 ? observedBitrateBps * 0.7 + sampleBps * 0.3 : sampleBps
        tightenBufferLimits(observedHeight, observedBitrateBps)
      }
    }
  })
  hls.on(Hls.Events.FRAG_BUFFERED, (_event, data) => fragmentPhase('buffered', data.frag))
  hls.on(Hls.Events.LEVEL_SWITCHED, (_event, data) => {
    if (!owner.current()) return
    handlers.onLevelSwitch?.(hls.autoLevelEnabled ? -1 : data.level, data.level)
  })
  hls.on(Hls.Events.ERROR, (_event, data) => {
    if (!owner.current()) return
    handlers.onDiagnosticError?.(data.type, data.details)
    if (data.details === 'bufferFullError' && hls.config) {
      // hls.js reduces maxMaxBufferLength on QuotaExceededError, but leaves backBufferLength
      // untouched; shrink both so trimBuffers immediately frees SourceBuffer quota.
      hls.config.backBufferLength = Math.max(localBuffer ? 6 : 12, Math.floor(hls.config.backBufferLength * 0.5))
      hls.config.maxBufferLength = Math.max(localBuffer ? 8 : 10, Math.floor(hls.config.maxBufferLength * 0.75))
      hls.config.maxMaxBufferLength = Math.max(hls.config.maxBufferLength, Math.floor(hls.config.maxMaxBufferLength * 0.75))
      if (Number.isFinite(hls.config.frontBufferFlushThreshold)) {
        hls.config.frontBufferFlushThreshold = Math.max(hls.config.maxMaxBufferLength + 4, 16)
      }
    }
    const error = translateHlsError(Hls, data)
    if (!data.fatal) {
      hadNonFatalError = true
      handlers.onError?.(error)
      return
    }
    hadNonFatalError = false
    resetStability()
    const recoverable = data.type === Hls.ErrorTypes.NETWORK_ERROR || data.type === Hls.ErrorTypes.MEDIA_ERROR
    if (!recoverable || recoveries >= maxRecoveries) {
      recovering = false
      recoveryTimedOut = false
      resumeAfterRecovery = false
      clearRecoveryTimer()
      lastRecoveryError = null
      handlers.onError?.({ ...error, recovering: false, hint: '自动恢复未成功，请重新载入片源' })
      owner.destroy()
      return
    }
    recoveries++
    recovering = true
    recoveryTimedOut = false
    resumeAfterRecovery ||= !video.paused && !video.ended
    lastRecoveryError = error
    clearRecoveryTimer()
    recoveryTimer = setTimeout(() => {
      recoveryTimer = null
      if (!owner.current() || !recovering) return
      recovering = false
      recoveryTimedOut = true
      resumeAfterRecovery = false
      const stale = lastRecoveryError
      lastRecoveryError = null
      if (stale) handlers.onError?.({ ...stale, recovering: false })
    }, RECOVERY_TIMEOUT_MS)
    handlers.onError?.({ ...error, recovering: true })
    if (!owner.current()) return
    // Documented recovery ladder: network errors retry the load, media errors
    // recover the buffer, anything else is unrecoverable.
    try {
      if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
        hls.startLoad()
      } else {
        // recoverMediaError() detaches & re-attaches MediaSource; invalidate stale pre-reset
        // audio confirmation and first-frame presentation before re-attaching.
        invalidateDecodedAudioState()
        handlers.onMediaReset?.()
        hls.recoverMediaError()
      }
    } catch {
      recovering = false
      recoveryTimedOut = false
      resumeAfterRecovery = false
      clearRecoveryTimer()
      lastRecoveryError = null
      if (owner.current()) handlers.onError?.({ ...error, recovering: false, hint: '自动恢复未成功，请重新载入片源' })
      owner.destroy()
    }
  })

  try {
    hls.loadSource(descriptor.url)
    if (owner.current()) hls.attachMedia(video)
  } catch (error) { owner.destroy(); throw error }

  return {
    mode: 'hlsjs',
    setLevel(level: number) {
      if (!owner.current()) return
      hls.currentLevel = level
      if (level < 0) hls.nextLevel = -1
    },
    livePosition() {
      if (!owner.current()) return null
      const position = hls.liveSyncPosition
      return position !== null && Number.isFinite(position) ? position : null
    },
    resumeLoad(startPosition?: number) {
      resumeExpiredLoad(startPosition)
    },
    pauseForHidden(): boolean {
      if (!owner.current() || rewindWindowExpired || hiddenPaused) return false
      hiddenPaused = true
      resumingFromHidden = false
      try { hls.stopLoad() } catch { /* Ignore detached loader. */ }
      return true
    },
    resumeFromHidden(): boolean {
      if (!owner.current() || !hiddenPaused) return false
      hiddenPaused = false
      if (!rewindWindowExpired) {
        resumingFromHidden = true
        enteredLiveWindow = false
        try { hls.startLoad(-1) } catch { /* Ignore detached loader. */ }
      }
      return true
    },
    destroy: owner.destroy,
  }
}

function nativeAttachment(video: HTMLVideoElement, url: string, owner: AttachmentOwner, handlers: AttachHandlers): MediaAttachment {
  const expected = new URL(url, video.ownerDocument.baseURI).href
  const onError = () => {
    // load() clears MediaError. A queued error for the previous resource must not
    // become an error for the new generation sharing this same element.
    if (!owner.current() || !video.error || video.src !== expected || (video.currentSrc && video.currentSrc !== expected)) return
    const error = translateNativeError(video.error.code)
    if (error) handlers.onError?.({ ...error, detail: errorDetails({ code: video.error.code, message: video.error.message, type: 'MediaError' }) })
  }
  video.addEventListener('error', onError)
  owner.cleanups.push(() => {
    video.removeEventListener('error', onError)
    video.removeAttribute('src')
    video.load()
  })
  video.src = url
  video.load()
  return {
    mode: 'native',
    setLevel() {
      // Native playback picks its own variant; nothing to switch.
    },
    livePosition: () => null,
    destroy: owner.destroy,
  }
}

function translateNativeError(code: number): MediaError | null {
  if (code === 1) return null // User/source cancellation is handled by the owner.
  if (code === 2) return { fatal: true, message: '媒体读取失败', hint: '检查网络或文件是否仍可访问，然后重新载入片源' }
  if (code === 3) return { fatal: true, message: '媒体解码失败', hint: '检查文件是否损坏，或选择受支持的视频编码' }
  if (code === 4) return { fatal: true, message: '不支持该媒体格式或编码', hint: '检查文件或地址，并选择受支持的媒体格式' }
  return { fatal: true, message: '媒体播放失败', hint: '请重新载入片源' }
}

interface HlsErrorData {
  fatal: boolean
  type: string
  details: string
  response?: { code?: number; text?: string }
  error?: unknown
}

/**
 * hls.js reports buffer starvation and stall-recovery nudges under MEDIA_ERROR, even
 * though the decoder itself has not failed. Keep them distinct from codec/decode failures.
 */
const HLS_BUFFER_STALL_DETAILS = new Set([
  'bufferStalledError',
  'bufferNudgeOnStall',
  'bufferSeekOverHole',
])

const HLS_NON_DECODE_MEDIA_DETAILS = new Set([
  ...HLS_BUFFER_STALL_DETAILS,
  'bufferFullError',
  'fragGap',
])

export function isHlsBufferStallError(details: string | undefined): boolean {
  return typeof details === 'string' && HLS_BUFFER_STALL_DETAILS.has(details)
}

export function isHlsNonDecodeMediaError(details: string | undefined): boolean {
  return typeof details === 'string' && HLS_NON_DECODE_MEDIA_DETAILS.has(details)
}

export function translateHlsError(
  Hls: HlsModule['default'],
  data: HlsErrorData,
): MediaError {
  const status = data.response?.code
  const detail = errorDetails({ type: data.type, details: data.details, fatal: data.fatal, status,
    error: data.error, responseMessage: data.response?.text })
  if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
    if (status === 403 || status === 401) {
      return {
        fatal: data.fatal, detail,
        message: `直播服务器拒绝连接（HTTP ${status}）`,
        hint: '播放地址可能已过期，请重新载入片源',
      }
    }
    if (data.details === 'manifestLoadError' || data.details === 'manifestParsingError') {
      return {
        fatal: data.fatal, detail,
        message: '无法加载播放列表',
        hint: '请检查地址是否有效，然后重新载入片源',
      }
    }
    return {
      fatal: data.fatal, detail,
      message: `直播连接失败${status ? `（HTTP ${status}）` : ''}`,
      hint: data.fatal ? '正在重试载入' : undefined,
    }
  }
  if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
    if (isHlsBufferStallError(data.details)) {
      return {
        fatal: data.fatal, detail,
        message: data.fatal ? '缓冲停滞，播放中断' : '缓冲不足',
        hint: data.fatal ? '正在尝试恢复缓冲' : '正在等待新分片或重新取流',
      }
    }
    if (data.details === 'bufferFullError') {
      return {
        fatal: data.fatal, detail,
        message: '播放缓冲已满',
        hint: data.fatal ? '正在尝试恢复缓冲' : '正在释放旧缓冲',
      }
    }
    if (data.details === 'fragGap') {
      return {
        fatal: data.fatal, detail,
        message: '分片存在时间间隙',
        hint: data.fatal ? '正在尝试跳过间隙恢复播放' : '正在跳过缺失分片',
      }
    }
    return {
      fatal: data.fatal, detail,
      message: '视频解码失败',
      hint: data.fatal ? '正在尝试恢复缓冲' : undefined,
    }
  }
  return { fatal: data.fatal, message: '播放器出错', detail }
}
