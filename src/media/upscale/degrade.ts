import type { UpscaleTier } from './plan'

export type TimingMode = 'timestamp-query' | 'queue-latency'

export interface OverloadObservation {
  timing?: TimingMode
  /** True when presentation/video callbacks observed skipped or delayed frames. */
  droppedFrame?: boolean
  /** Number of uncompleted GPU queue submissions in flight when this frame was submitted. */
  queueDepth?: number
}

const TIER_RANK: Record<UpscaleTier, number> = { off: 0, performance: 1, quality: 2 }

/** Both sustained recent overload and the full window ratio must agree before lowering a tier. */
export class DegradeController {
  private recent: boolean[] = []
  private current: UpscaleTier

  constructor(tier: UpscaleTier, private readonly sustained = 30, private readonly window = 60, private readonly ratio = 0.8) {
    this.current = tier
  }

  get tier(): UpscaleTier { return this.current }

  /** Clear historical overload samples on source reset without ever upgrading the active tier. */
  resetWindow(): void {
    this.recent = []
  }

  /** Step down immediately (e.g. optional SPAN model unavailable) without ever upgrading. */
  force(tier: UpscaleTier): boolean {
    if (TIER_RANK[tier] >= TIER_RANK[this.current]) return false
    this.current = tier
    this.recent = []
    return true
  }

  observe(milliseconds: number, frameInterval: number, options?: OverloadObservation): UpscaleTier | null {
    if (this.current === 'off' || !Number.isFinite(milliseconds) || milliseconds < 0 || !Number.isFinite(frameInterval) || frameInterval <= 0) return null
    let overloaded: boolean
    if (options?.timing === 'queue-latency') {
      // onSubmittedWorkDone measures full CPU->GPU IPC + compositor latency, not GPU execution time alone.
      // Only treat queue-latency as overloaded when it clearly stalls beyond normal pipelining or coincides with frame drops / backlog.
      const severeThreshold = Math.max(frameInterval * 3, frameInterval + 40)
      const droppedThreshold = Math.max(frameInterval * 1.5, frameInterval + 8)
      const backlogThreshold = Math.max(frameInterval * 2, frameInterval + 16)
      overloaded = milliseconds > severeThreshold
        || (options.droppedFrame === true && milliseconds > droppedThreshold)
        || ((options.queueDepth ?? 0) >= 3 && milliseconds > backlogThreshold)
    } else {
      // GPU pass alone exceeding the frame budget — or consuming >85% of it while frames are actively dropping —
      // leaves insufficient headroom for dual-video decode and desktop composition.
      overloaded = milliseconds > frameInterval
        || (options?.droppedFrame === true && milliseconds > frameInterval * 0.85)
    }
    this.recent.push(overloaded)
    if (this.recent.length > this.window) this.recent.shift()
    if (!overloaded || this.recent.length < this.window) return null
    const tailLength = Math.min(this.sustained, this.recent.length)
    let totalOverloaded = 0
    let tailOverloaded = 0
    const tailStart = this.recent.length - tailLength
    for (let i = 0; i < this.recent.length; i++) {
      if (!this.recent[i]) continue
      totalOverloaded++
      if (i >= tailStart) tailOverloaded++
    }
    if (tailOverloaded / tailLength < this.ratio || totalOverloaded / this.window < this.ratio) return null
    this.current = this.current === 'quality' ? 'performance' : 'off'
    this.recent = []
    return this.current
  }
}
