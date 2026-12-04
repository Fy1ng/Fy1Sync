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

/** Both sustained overload and the recent ratio must agree before lowering a tier. */
export class DegradeController {
  private consecutive = 0
  private recent: boolean[] = []
  private current: UpscaleTier

  constructor(tier: UpscaleTier, private readonly sustained = 30, private readonly window = 60, private readonly ratio = 0.8) {
    this.current = tier
  }

  get tier(): UpscaleTier { return this.current }

  /** Step down immediately (e.g. optional SPAN model unavailable) without ever upgrading. */
  force(tier: UpscaleTier): boolean {
    if (TIER_RANK[tier] >= TIER_RANK[this.current]) return false
    this.current = tier
    this.consecutive = 0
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
      overloaded = milliseconds > frameInterval
    }
    this.consecutive = overloaded ? this.consecutive + 1 : 0
    this.recent.push(overloaded)
    if (this.recent.length > this.window) this.recent.shift()
    if (this.consecutive < this.sustained || this.recent.length < this.window
      || this.recent.filter(Boolean).length / this.window < this.ratio) return null
    this.current = this.current === 'quality' ? 'performance' : 'off'
    this.consecutive = 0
    this.recent = []
    return this.current
  }
}
