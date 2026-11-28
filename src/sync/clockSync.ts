/**
 * Renderer-driven NTP-style clock calibration.
 *
 * Frame timestamps and playback anchors are measured on the renderer's monotonic
 * `performance.now()` clock. Because Electron main and renderer processes have
 * different monotonic origins, round-trip pings start and finish in the renderer
 * so `serverNowMs ≈ performance.now() + offsetMs`.
 */

export interface ClockSample {
  t0: number
  t3: number
  serverNowMs: number
  rttMs: number
  offsetMs: number
}

export interface ClockSyncState {
  calibrated: boolean
  offsetMs: number
  bestRttMs: number | null
  sampleCount: number
  lastCalibratedAt: number | null
}

export interface ClockSyncOptions {
  /** Keep the lowest-RTT samples from a sliding window to reject queuing spikes. */
  windowSize?: number
  /** Reject extreme spikes above this RTT once calibrated. */
  maxAcceptedRttMs?: number
  /** Smooth drift updates after initial calibration to avoid abrupt jumps. */
  smoothingAlpha?: number
}

const DEFAULT_WINDOW = 8
const DEFAULT_MAX_RTT = 4_000
const DEFAULT_ALPHA = 0.25

export class RendererClockSync {
  private readonly windowSize: number
  private readonly maxAcceptedRttMs: number
  private readonly smoothingAlpha: number
  private readonly samples: ClockSample[] = []
  private offsetMs = 0
  private calibrated = false
  private lastCalibratedAt: number | null = null

  constructor(options: ClockSyncOptions = {}) {
    this.windowSize = options.windowSize ?? DEFAULT_WINDOW
    this.maxAcceptedRttMs = options.maxAcceptedRttMs ?? DEFAULT_MAX_RTT
    this.smoothingAlpha = options.smoothingAlpha ?? DEFAULT_ALPHA
  }

  record(t0: number, t3: number, serverNowMs: number): ClockSample | null {
    if (!Number.isFinite(t0) || !Number.isFinite(t3) || !Number.isFinite(serverNowMs)) return null
    const rttMs = t3 - t0
    if (rttMs < 0 || rttMs > this.maxAcceptedRttMs) return null
    const midpoint = t0 + rttMs / 2
    const offsetMs = serverNowMs - midpoint
    const sample: ClockSample = { t0, t3, serverNowMs, rttMs, offsetMs }
    this.samples.push(sample)
    while (this.samples.length > this.windowSize) this.samples.shift()

    const best = this.bestSample()!
    if (!this.calibrated) {
      this.offsetMs = best.offsetMs
      this.calibrated = true
    } else if (Math.abs(best.offsetMs - this.offsetMs) > 2_000) {
      // Large jump (e.g. sleep/resume or relay restart): snap directly to best sample.
      this.offsetMs = best.offsetMs
    } else {
      this.offsetMs = this.offsetMs + (best.offsetMs - this.offsetMs) * this.smoothingAlpha
    }
    this.lastCalibratedAt = t3
    return sample
  }

  toServerMs(rendererNowMs: number): number {
    return rendererNowMs + this.offsetMs
  }

  state(): ClockSyncState {
    const best = this.bestSample()
    return {
      calibrated: this.calibrated,
      offsetMs: this.offsetMs,
      bestRttMs: best ? best.rttMs : null,
      sampleCount: this.samples.length,
      lastCalibratedAt: this.lastCalibratedAt,
    }
  }

  reset(): void {
    this.samples.length = 0
    this.offsetMs = 0
    this.calibrated = false
    this.lastCalibratedAt = null
  }

  private bestSample(): ClockSample | null {
    if (this.samples.length === 0) return null
    let best = this.samples[0]!
    for (let i = 1; i < this.samples.length; i++) {
      if (this.samples[i]!.rttMs < best.rttMs) best = this.samples[i]!
    }
    return best
  }
}
