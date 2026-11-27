import { FrameGrabber, FULL_FRAME_ROI, startFrameLoop } from '../recognition/frameGrabber'
import { SOURCE_ROLES, type SourceRole } from '../core/types'
import type { FrameHashConfig, HashRequest, HashResponse } from './frameHashProtocol'
import type { HashFrame, HashMatch } from './frameHashCore.mjs'
import type { OffsetEstimate } from '../core/offsetEstimator'

export interface FrameMeasurement {
  estimate?: OffsetEstimate; message?: string; samples: Record<SourceRole, number>
}
export interface FrameMeasureRequest {
  windowMs: number; appliedOffsetSeconds: number; fresh: boolean; signal: { readonly aborted: boolean }
}
interface Anchor { media: number; wall: number; rate: number; epoch: string }
interface SamplerOptions {
  video(role: SourceRole): HTMLVideoElement
  revision(role: SourceRole): string
  config(): FrameHashConfig
  /** Roles that should be sampled; defaults to both roles for dual-stream local matching. */
  activeRoles?(): readonly SourceRole[]
  paused?(): boolean
  onStatus(status: string): void
}
const REASONS: Record<string, string> = {
  'short-window': '暂未对上，若两路差几十秒请多播一会儿再试',
  'no-candidates': '暂未对上，若两路差几十秒请多播一会儿再试',
  'insufficient-sequence': '暂未对上，若两路差几十秒请多播一会儿再试',
  'ambiguous-sequence': '画面存在多个相似片段，请等进入比赛画面后再试',
  'static-sequence': '当前画面静止，请等比赛画面走动后再试',
  'inconsistent-motion': '两路画面变化不一致，请确认是同一局同视角比赛',
}

function describeRejection(reason: string | undefined, historySpan: Record<SourceRole, number>): string {
  if (reason === 'ambiguous-sequence' || reason === 'static-sequence' || reason === 'inconsistent-motion') {
    return REASONS[reason]!
  }
  const minSpan = Math.min(historySpan.official, historySpan.commentary)
  if (minSpan >= 50) {
    return '未找到相同画面，请确认两路是同一局同视角比赛（差值不超过 60 秒）'
  }
  return REASONS[reason ?? ''] ?? '暂未对上，若两路差几十秒请多播一会儿再试'
}

/**
 * Shared single-grabber frame hub feeding both local dual-stream matching and
 * on-demand cross-peer fingerprint export/matching without contending for the
 * per-video `FrameGrabber` readback slot.
 */
export class FrameHashSampler {
  private worker: Worker | null = null
  private readonly grabbers: Record<SourceRole, FrameGrabber> = {
    official: new FrameGrabber(() => performance.now()), commentary: new FrameGrabber(() => performance.now()),
  }
  private readonly stops: (() => void)[] = []
  private readonly epoch: Record<SourceRole, string> = { official: '', commentary: '' }
  private readonly inFlight = { official: false, commentary: false }
  private readonly lastCapture = { official: -Infinity, commentary: -Infinity }
  private readonly anchors: Partial<Record<SourceRole, Anchor>> = {}
  private readonly pending = new Map<number, (response: HashResponse | null) => void>()
  private id = 0
  private active = false
  private disposed = false
  private error = ''

  constructor(private readonly options: SamplerOptions) {
    this.worker = new Worker(new URL('./frameHash.worker.ts', import.meta.url), { type: 'module', name: 'frame-matching' })
    this.worker.onmessage = (event: MessageEvent<HashResponse>) => {
      if (this.disposed) return
      const result = event.data
      if (result.type === 'ack') {
        this.inFlight[result.role] = false
      } else if (result.type === 'error') {
        this.error = result.message
        this.options.onStatus(result.message)
        for (const resolve of this.pending.values()) resolve(null)
        this.pending.clear()
      } else {
        const resolve = this.pending.get(result.id)
        if (resolve) {
          this.pending.delete(result.id)
          resolve(result)
        }
      }
    }
    this.worker.onerror = () => {
      this.error = '画面匹配失败，请重新载入后重试'
      for (const resolve of this.pending.values()) resolve(null)
      this.pending.clear()
      this.options.onStatus(this.error)
    }
    for (const role of SOURCE_ROLES) {
      const video = options.video(role)
      this.stops.push(startFrameLoop(video, 60, (media, timing) => {
        if (this.disposed || this.error || options.paused?.()) return
        const allowed = options.activeRoles ? options.activeRoles() : SOURCE_ROLES
        if (!allowed.includes(role)) return
        const revision = options.revision(role)
        const epoch = `${revision}:${video.videoWidth}x${video.videoHeight}`
        if (epoch !== this.epoch[role]) this.invalidate(role, epoch)
        if (!this.rolePlayable(role)) return
        const wall = performance.now()
        const presented = timing ? wall + timing.expectedDisplayTime - timing.callbackTime : wall
        this.anchors[role] = { media, wall: presented, rate: video.playbackRate, epoch }
        // In solo peer-sync mode (single active role, no local dual-stream measurement),
        // sample directly at the ~5fps history cadence to cut GPU readback & DCT CPU by ~67%.
        const interval = this.active ? 0 : allowed.length === 1 ? 0.19 : 1 / 15
        if (media - this.lastCapture[role] < interval || this.inFlight[role] || this.grabbers[role].busy) return
        this.lastCapture[role] = media
        const roi = options.config().regions[role] ?? FULL_FRAME_ROI
        void this.grabbers[role].grabScaledAsync(video, roi, 128, media).then(result => {
          if (!result.ok || this.disposed || this.epoch[role] !== epoch || video.seeking || video.paused) return
          this.inFlight[role] = true
          this.post({ type: 'frame', role, pts: media, wall: presented, epoch,
            width: result.frame.width, height: result.frame.height, pixels: result.frame.pixels,
            masks: options.config().masks }, [result.frame.pixels.buffer as ArrayBuffer])
        })
      }))
    }
    this.options.onStatus('正在寻找共同画面')
  }

  private post(message: HashRequest, transfer: Transferable[] = []): void { this.worker?.postMessage(message, transfer) }
  private invalidate(role: SourceRole, epoch: string): void {
    this.epoch[role] = epoch
    this.lastCapture[role] = -Infinity
    this.inFlight[role] = false
    delete this.anchors[role]
    this.grabbers[role].cancel()
    this.post({ type: 'reset', role })
    this.options.onStatus('正在重新寻找共同画面')
  }
  private rolePlayable(role: SourceRole): boolean {
    const video = this.options.video(role)
    return !video.paused && !video.seeking && !video.ended && video.readyState >= 3
  }
  private playable(): boolean {
    return SOURCE_ROLES.every(role => this.rolePlayable(role))
  }
  private requestWorker<T extends HashResponse>(
    build: (id: number) => HashRequest,
    guard: (response: HashResponse) => response is T,
    timeoutMs = 5000,
  ): Promise<T | null> {
    if (this.disposed || this.error || !this.worker) return Promise.resolve(null)
    return new Promise(resolve => {
      const id = ++this.id
      const timer = setTimeout(() => finish(null), timeoutMs)
      const finish = (value: T | null): void => {
        clearTimeout(timer)
        this.pending.delete(id)
        resolve(value)
      }
      this.pending.set(id, response => finish(response && guard(response) ? response : null))
      try {
        this.post(build(id))
      } catch {
        finish(null)
      }
    })
  }

  private query(fresh: boolean): Promise<Extract<HashResponse, { type: 'result' }> | null> {
    return this.requestWorker(
      id => ({ type: 'match', id, fresh }),
      (response): response is Extract<HashResponse, { type: 'result' }> => response.type === 'result',
    )
  }

  /** Export a bounded ~5fps history window for the given reference role (on-demand for peer sync). */
  async exportPeerWindow(role: SourceRole, maxSeconds = 60): Promise<HashFrame[]> {
    const response = await this.requestWorker(
      id => ({ type: 'export-peer-window', id, role, maxSeconds }),
      (res): res is Extract<HashResponse, { type: 'peer-window' }> => res.type === 'peer-window',
    )
    return response?.frames ?? []
  }

  /** Match local ~5fps history for `role` against a remote peer's fingerprint window inside the worker. */
  async matchPeerFrames(
    role: SourceRole,
    remoteFrames: HashFrame[],
  ): Promise<{ match: HashMatch; localSpan: number } | null> {
    if (!Array.isArray(remoteFrames) || remoteFrames.length > 400) {
      return { match: { status: 'rejected', reason: 'invalid-remote-frames' }, localSpan: 0 }
    }
    let prevPts = -Infinity
    for (let i = 0; i < remoteFrames.length; i++) {
      const frame = remoteFrames[i]
      if (!frame || !Number.isFinite(frame.pts) || frame.pts <= prevPts || !frame.fp) {
        return { match: { status: 'rejected', reason: 'invalid-remote-frames' }, localSpan: 0 }
      }
      prevPts = frame.pts
    }
    const response = await this.requestWorker(
      id => ({ type: 'match-peer', id, role, remoteFrames }),
      (res): res is Extract<HashResponse, { type: 'peer-match' }> => res.type === 'peer-match',
      8000,
    )
    return response ? { match: response.match, localSpan: response.localSpan } : null
  }

  async measure(request: FrameMeasureRequest): Promise<FrameMeasurement> {
    this.active = true
    const started = performance.now()
    const epochs = SOURCE_ROLES.map(role => this.options.revision(role))
    const samples = { official: 0, commentary: 0 }
    let message = '尚未取得足够的共同画面，请继续播放后重试'
    if (request.fresh) this.post({ type: 'fresh', since: started })
    try {
      const duration = Math.max(request.windowMs, request.fresh ? 6000 : 9000)
      while (performance.now() - started < duration) {
        if (request.signal.aborted || this.disposed) return { samples, message: '画面匹配已取消' }
        if (!this.playable()) return { samples, message: '两路画面需要保持播放，请等待缓冲完成后重试' }
        if (this.error) return { samples, message: this.error }
        await new Promise(resolve => setTimeout(resolve, 500))
        if (request.signal.aborted || this.disposed) return { samples, message: '画面匹配已取消' }
        if (SOURCE_ROLES.some((role, i) => this.options.revision(role) !== epochs[i])) {
          return { samples, message: '画面匹配期间发生换源或跳转，请重试' }
        }
        const response = await this.query(request.fresh)
        if (!response || request.signal.aborted || this.disposed) continue
        Object.assign(samples, response.counts)
        const match = response.match
        if (match.status !== 'ok' || match.offset === undefined || (match.pairs?.length ?? 0) < 20
          || (match.span ?? 0) < 1.25 || (match.residual ?? Infinity) > (response.coarse ? 0.1 : 0.025)) {
          message = describeRejection(match.reason, response.historySpan ?? { official: 0, commentary: 0 })
          this.options.onStatus(message)
          continue
        }
        const a = this.anchors.official, b = this.anchors.commentary
        const wall = performance.now()
        if (!a || !b || wall - a.wall > 350 || wall - b.wall > 350 || !this.playable()
          || SOURCE_ROLES.some((role, i) => this.options.revision(role) !== epochs[i])) continue
        const currentA = a.media + (wall - a.wall) / 1000 * a.rate
        const currentB = b.media + (wall - b.wall) / 1000 * b.rate
        const residual = currentA - currentB - match.offset
        const total = request.appliedOffsetSeconds + residual
        if (!Number.isFinite(total) || Math.abs(total) > 60) {
          return {
            samples,
            message: Number.isFinite(total)
              ? `两路相差约 ${Math.round(Math.abs(total))} 秒（最多支持 60 秒），请确认是同一局或先同步时间`
              : '两路偏差超出 60 秒可调整范围，请确认是同一局或先同步时间',
          }
        }
        const round = (value: number): number => Math.round(value * 1000) / 1000
        this.options.onStatus('已找到共同画面')
        return { samples, estimate: {
          status: 'ok', residualSeconds: round(residual), totalOffsetSeconds: round(total),
          direction: Math.abs(total) <= 0.1 ? 'none' : total > 0 ? 'official' : 'commentary',
          rewindSeconds: Math.abs(total) <= 0.1 ? 0 : round(Math.abs(total)), confidence: match.confidence ?? 0,
          officialAnchorSpread: match.residual ?? 0, commentaryAnchorSpread: match.residual ?? 0,
          officialEvents: match.pairs!.length, commentaryEvents: match.pairs!.length,
        } }
      }
      return { samples, message }
    } finally { this.active = false }
  }

  dispose(): void {
    this.disposed = true
    for (const stop of this.stops) stop()
    for (const role of SOURCE_ROLES) this.grabbers[role].dispose()
    for (const resolve of this.pending.values()) resolve(null)
    this.pending.clear()
    this.worker?.terminate()
    this.worker = null
  }
}
