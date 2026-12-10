import type { MediaDescriptor } from '../core/types'
import { attachMedia, type MediaAttachment, type MediaError } from './hlsController'
import { PlaybackControls } from './playbackControls'

/** One extra stream owns one stable element; layout and draggable mounts are UI work. */
export class IndependentMedia {
  readonly video: HTMLVideoElement
  readonly controls: PlaybackControls
  private readonly compactBuffer: boolean
  private attachment: MediaAttachment | null = null
  private abort: AbortController | null = null
  private generation = 0
  private disposed = false
  private live: boolean | undefined
  private failure: MediaError | null = null
  private readonly errorListeners = new Set<(error: MediaError | null) => void>()
  constructor(readonly id: string, options: { compactBuffer?: boolean } = {}) {
    this.compactBuffer = Boolean(options.compactBuffer)
    this.video = document.createElement('video')
    this.video.dataset.streamId = id
    this.video.className = 'media-element'
    this.video.playsInline = true
    this.video.crossOrigin = 'anonymous'
    this.video.muted = true
    this.controls = new PlaybackControls(this.video, () => this.live, undefined, () => this.attachment?.livePosition() ?? null)
  }
  mount(container: HTMLElement | null): void {
    if (this.disposed || !container) { this.video.remove(); return }
    if (this.video.parentElement !== container) container.appendChild(this.video)
  }
  error(): MediaError | null { return this.failure }
  subscribeErrors(listener: (error: MediaError | null) => void): () => void {
    this.errorListeners.add(listener)
    listener(this.failure)
    return () => { this.errorListeners.delete(listener) }
  }
  private publishError(error: MediaError | null): void {
    this.failure = error
    for (const listener of this.errorListeners) listener(error)
  }
  async load(descriptor: MediaDescriptor): Promise<void> {
    if (this.disposed) throw new Error('播放会话已关闭')
    const revision = ++this.generation
    this.abort?.abort()
    this.attachment?.destroy()
    this.attachment = null
    this.live = undefined
    this.publishError(null)
    const controller = new AbortController()
    this.abort = controller
    const attachment = await attachMedia(this.video, descriptor, {
      onLiveHint: value => { if (revision === this.generation) this.live = value },
      onError: error => { if (revision === this.generation && !this.disposed) this.publishError(error) },
      onRecovered: () => { if (revision === this.generation && !this.disposed) this.publishError(null) },
    }, controller.signal, this.compactBuffer ? { compactBuffer: true } : undefined)
    if (revision !== this.generation || this.disposed) attachment.destroy()
    else this.attachment = attachment
  }
  isLive(): boolean | undefined { return this.live }
  /**
   * Pause decoding and HLS segment loading for a split-screen tile hidden behind focus mode.
   * Returns true only when this call actively paused live playback.
   */
  pauseForHidden(): boolean {
    if (this.disposed || this.video.paused) return false
    const loaderPaused = this.attachment?.pauseForHidden ? this.attachment.pauseForHidden() : true
    if (this.attachment?.pauseForHidden && !loaderPaused) return false
    this.video.pause()
    return true
  }
  /** Resume a tile that was previously paused by `pauseForHidden()`, jumping smoothly back to live. */
  async resumeFromHidden(): Promise<boolean> {
    if (this.disposed) return false
    const revision = this.generation
    this.attachment?.resumeFromHidden?.()
    if (this.live !== false) {
      const seekResult = await this.controls.returnToLive().catch(() => null)
      if (this.disposed || revision !== this.generation) return false
      if (seekResult && seekResult.reason === 'cancelled') return false
    }
    if (this.disposed || revision !== this.generation) return false
    try {
      await this.video.play()
      return !this.disposed && revision === this.generation
    } catch {
      return false
    }
  }
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    ++this.generation
    this.abort?.abort()
    this.attachment?.destroy()
    this.controls.dispose()
    this.errorListeners.clear()
    this.video.pause()
    this.video.removeAttribute('src')
    this.video.load()
    this.video.remove()
  }
}
