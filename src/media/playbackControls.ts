import { clampLiveUserSeek, clampPlayableSeek, latestPlayableTime, liveSyncTarget, readTimebase, SEEK_TOLERANCE_SECONDS } from './timebase'
import { errorDetails, type ErrorDetails } from '../core/errorDetails'

export { latestPlayableTime }

const SEEK_NOOP_TOLERANCE_SECONDS = 0.01
const SEEK_FLOAT_EPSILON = 1e-6

function withinSeekThreshold(delta: number, threshold: number): boolean {
  return threshold === 0 ? delta === 0 : delta <= threshold + SEEK_FLOAT_EPSILON
}

export interface PlaybackSeekOptions {
  /** Override landing tolerance in seconds (defaults to SEEK_TOLERANCE_SECONDS for coarse seeks). */
  toleranceSeconds?: number
  /** Override early-return no-op threshold in seconds (defaults to min(tolerance, 0.01 s)). */
  noopToleranceSeconds?: number
}

export interface PlaybackSeekResult { ok: boolean; target: number | null; clamped: boolean; reason: 'unavailable' | 'cancelled' | 'timeout' | null; detail?: ErrorDetails }
export interface NativePipResult { ok: boolean; active: boolean; reason: 'unsupported' | 'not-ready' | 'user-gesture-required' | 'failed' | null; detail?: ErrorDetails }

function videoBufferedEnd(video: HTMLVideoElement): number | null {
  const { buffered, currentTime } = video
  if (!buffered || buffered.length === 0) return null
  for (let index = 0; index < buffered.length; index += 1) {
    if (currentTime >= buffered.start(index) - 0.25 && currentTime <= buffered.end(index)) {
      return buffered.end(index)
    }
  }
  return buffered.end(buffered.length - 1)
}

/** Headless media controls. Claude binds gestures/keys without owning or remounting video. */
export class PlaybackControls {
  private cancelSeek: (() => void) | null = null
  private disposed = false
  constructor(readonly video: HTMLVideoElement, private readonly isLive?: () => boolean | undefined, private readonly timeoutMs = 8_000,
    private readonly livePosition: () => number | null = () => null) {}
  async seekBy(seconds: number, options?: PlaybackSeekOptions): Promise<PlaybackSeekResult> {
    if (!Number.isFinite(seconds) || Math.abs(seconds) > 86_400) return this.unavailable()
    return this.seekTo(this.video.currentTime + seconds, options)
  }
  async returnToLive(): Promise<PlaybackSeekResult> {
    const timebase = readTimebase(this.video, this.isLive?.())
    if (!timebase) return this.unavailable()
    const bufferedEnd = videoBufferedEnd(this.video)
    const src = this.video.currentSrc || this.video.getAttribute('src') || ''
    const localBuffer = src.includes('/buffer/')
    const target = bufferedEnd !== null || localBuffer
      ? liveSyncTarget(timebase, { bufferedEnd, livePosition: this.livePosition(), currentTime: this.video.currentTime, localBuffer })
      : latestPlayableTime(timebase, this.livePosition())
    if (target === null) return this.unavailable()
    if (target <= this.video.currentTime + 0.05) {
      return { ok: true, target: this.video.currentTime, clamped: false, reason: null }
    }
    return this.seekTo(target)
  }
  seekTo(target: number, options?: PlaybackSeekOptions): Promise<PlaybackSeekResult> {
    if (this.disposed || !Number.isFinite(target) || this.video.readyState < 1) return Promise.resolve(this.unavailable())
    const timebase = readTimebase(this.video, this.isLive?.())
    if (!timebase) return Promise.resolve(this.unavailable())
    this.cancelSeek?.()
    const bufferedEnd = videoBufferedEnd(this.video)
    const src = this.video.currentSrc || this.video.getAttribute('src') || ''
    const next = bufferedEnd !== null || src.includes('/buffer/')
      ? clampLiveUserSeek(target, timebase, { bufferedEnd, livePosition: this.livePosition(), currentTime: this.video.currentTime, localBuffer: src.includes('/buffer/') })
      : clampPlayableSeek(target, timebase, this.livePosition())
    const baseTolerance =
      options?.toleranceSeconds !== undefined && Number.isFinite(options.toleranceSeconds) && options.toleranceSeconds >= 0
        ? options.toleranceSeconds
        : SEEK_TOLERANCE_SECONDS
    const noopTolerance =
      options?.noopToleranceSeconds !== undefined && Number.isFinite(options.noopToleranceSeconds) && options.noopToleranceSeconds >= 0
        ? options.noopToleranceSeconds
        : Math.min(baseTolerance, SEEK_NOOP_TOLERANCE_SECONDS)
    const requestedDelta = Math.abs(this.video.currentTime - next.target)
    if (!this.video.seeking && withinSeekThreshold(requestedDelta, noopTolerance)) {
      return Promise.resolve({ ok: true, target: next.target, clamped: next.clamped, reason: null })
    }
    const landingTolerance =
      options?.toleranceSeconds !== undefined && Number.isFinite(options.toleranceSeconds) && options.toleranceSeconds >= 0
        ? baseTolerance
        : !withinSeekThreshold(requestedDelta, noopTolerance) && requestedDelta < baseTolerance
          ? Math.max(noopTolerance, requestedDelta * 0.5)
          : baseTolerance
    return new Promise(resolve => {
      let done = false
      const finish = (ok: boolean, reason: PlaybackSeekResult['reason'], detail?: unknown) => {
        if (done) return
        done = true
        clearTimeout(timer)
        this.video.removeEventListener('seeked', onSeek)
        this.video.removeEventListener('emptied', onCancel)
        if (this.cancelSeek === onCancel) this.cancelSeek = null
        resolve({ ok, target: next.target, clamped: next.clamped, reason, ...(detail === undefined ? {} : { detail: errorDetails(detail) }) })
      }
      const onSeek = () => {
        if (this.video.seeking) return
        if (withinSeekThreshold(Math.abs(this.video.currentTime - next.target), landingTolerance)) finish(true, null)
      }
      const onCancel = () => finish(false, 'cancelled')
      const timer = setTimeout(() => finish(false, 'timeout'), this.timeoutMs)
      this.cancelSeek = onCancel
      this.video.addEventListener('seeked', onSeek)
      this.video.addEventListener('emptied', onCancel)
      try { this.video.currentTime = next.target } catch (error) { finish(false, 'unavailable', error) }
    })
  }
  supportsNativePip(): boolean {
    return !this.disposed && this.video.ownerDocument.pictureInPictureEnabled === true
      && typeof this.video.requestPictureInPicture === 'function' && !this.video.disablePictureInPicture
  }
  /** Invoke directly from the gesture handler so transient activation is preserved. */
  async toggleNativePip(): Promise<NativePipResult> {
    const document = this.video.ownerDocument
    if (!this.supportsNativePip()) return { ok: false, active: false, reason: 'unsupported' }
    if (this.video.readyState < 1 || !this.video.videoWidth) return { ok: false, active: false, reason: 'not-ready' }
    try {
      if (document.pictureInPictureElement === this.video) await document.exitPictureInPicture()
      else await this.video.requestPictureInPicture()
      return { ok: true, active: document.pictureInPictureElement === this.video, reason: null }
    } catch (error) {
      return { ok: false, active: document.pictureInPictureElement === this.video,
        reason: error instanceof DOMException && error.name === 'NotAllowedError' ? 'user-gesture-required' : 'failed', detail: errorDetails(error) }
    }
  }
  dispose(): void { this.disposed = true; this.cancelSeek?.() }
  private unavailable(): PlaybackSeekResult { return { ok: false, target: null, clamped: false, reason: 'unavailable' } }
}
