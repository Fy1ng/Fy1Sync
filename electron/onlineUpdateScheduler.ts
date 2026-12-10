import type { OnlineUpdateState } from './onlineUpdateContracts'

export const PERIODIC_UPDATE_CHECK_INTERVAL_MS = 30 * 60_000
export const RESUME_UPDATE_CHECK_DELAY_MS = 5_000
const MIN_UPDATE_CHECK_INTERVAL_MS = 50

export interface OnlineUpdateSchedulerOptions {
  /** Reads local update state without starting network I/O. */
  getState: () => OnlineUpdateState
  /** Executes a remote update check and returns the refreshed state. */
  check: () => Promise<OnlineUpdateState>
  /** Optional external guard (e.g. skip while quitting or confirming installer launch). */
  canCheck?: () => boolean
  /**
   * Sends the update prompt to an active, ready primary window.
   * Returns `true` only if the prompt was actually delivered.
   */
  notify: (state: OnlineUpdateState) => boolean
  /** Reports unexpected background scheduling errors without interrupting playback. */
  onError?: (error: unknown) => void
  /** Interval between background checks in milliseconds. Defaults to 30 minutes. */
  intervalMs?: number
  /** Short network-settle delay after system wake in milliseconds. Defaults to 5 seconds. */
  resumeDelayMs?: number
  now?: () => number
  setTimer?: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void
}

export function isPromptableOnlineUpdate(state: OnlineUpdateState): boolean {
  const update = state.application
  return state.phase === 'idle'
    && typeof update.version === 'string'
    && update.version.length > 0
    && (update.phase === 'available' || update.phase === 'incompatible' || update.phase === 'ready')
}

function resolveInterval(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < MIN_UPDATE_CHECK_INTERVAL_MS) {
    return fallback
  }
  return Math.trunc(value)
}

function resolveDelay(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return fallback
  }
  return Math.trunc(value)
}

/**
 * Coordinates the post-boot and periodic background online-update checks.
 *
 * - Runs once when started (after healthy boot), then re-arms every `intervalMs` (30 min).
 * - Deduplicates scheduled prompts per application version within the running session,
 *   while immediately prompting when a newer version is published.
 * - Skips background ticks while a manual check, download, or installer transition is active
 *   so background polling never joins an active download promise or races exit confirmation.
 */
export class OnlineUpdateScheduler {
  private readonly intervalMs: number
  private readonly resumeDelayMs: number
  private readonly now: () => number
  private readonly setTimer: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>
  private readonly clearTimer: (timer: ReturnType<typeof setTimeout>) => void
  private timer: ReturnType<typeof setTimeout> | null = null
  private inFlight: Promise<void> | null = null
  private startedAt: number | null = null
  private lastCheckAt: number | null = null
  private lastPromptedVersion: string | null = null
  private started = false
  private disposed = false

  constructor(private readonly options: OnlineUpdateSchedulerOptions) {
    this.intervalMs = resolveInterval(options.intervalMs, PERIODIC_UPDATE_CHECK_INTERVAL_MS)
    this.resumeDelayMs = resolveDelay(options.resumeDelayMs, RESUME_UPDATE_CHECK_DELAY_MS)
    this.now = options.now ?? Date.now
    this.setTimer = options.setTimer ?? setTimeout
    this.clearTimer = options.clearTimer ?? clearTimeout
  }

  /** Starts the initial check and recurring 30-minute background schedule. */
  start(): void {
    if (this.disposed || this.started) return
    this.started = true
    this.startedAt = this.now()
    void this.runScheduled()
  }

  /** Executes an explicit check immediately (used by test hooks). */
  checkNow(options: { forcePrompt?: boolean } = {}): Promise<void> {
    if (this.disposed) return Promise.resolve()
    return this.executeCheck(options.forcePrompt ?? true)
  }

  /** Re-aligns the background schedule after system sleep/resume using wall-clock time. */
  onResume(): void {
    if (!this.started || this.disposed || this.inFlight) return
    const reference = this.lastCheckAt ?? this.startedAt
    if (reference === null) return
    const now = this.now()
    if (now < reference) {
      // Clock stepped backward: keep any already-armed timer intact; it will re-anchor `lastCheckAt` when it fires.
      if (this.timer !== null) return
      this.lastCheckAt = now
      this.arm(this.intervalMs)
      return
    }
    const elapsed = now - reference
    const settleDelay = Math.min(this.resumeDelayMs, this.intervalMs)
    const nextDelay = elapsed >= this.intervalMs
      ? settleDelay
      : Math.max(settleDelay, this.intervalMs - elapsed)
    this.arm(nextDelay)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.clearPendingTimer()
  }

  private clearPendingTimer(): void {
    if (this.timer !== null) {
      this.clearTimer(this.timer)
      this.timer = null
    }
  }

  private arm(delayMs: number): void {
    this.clearPendingTimer()
    if (this.disposed) return
    const timer = this.setTimer(() => {
      if (this.timer === timer) this.timer = null
      void this.runScheduled()
    }, delayMs)
    if (timer && typeof timer === 'object' && 'unref' in timer && typeof timer.unref === 'function') {
      timer.unref()
    }
    this.timer = timer
  }

  private shouldSkipBackgroundCheck(): boolean {
    if (this.disposed) return true
    if (this.options.canCheck && !this.options.canCheck()) return true
    const current = this.options.getState()
    return current.phase === 'unconfigured'
      || current.phase === 'checking'
      || current.application.phase === 'downloading'
  }

  private async runScheduled(): Promise<void> {
    if (this.disposed) return
    this.clearPendingTimer()
    if (this.inFlight) {
      for (;;) {
        const pending = this.inFlight
        if (!pending || this.disposed) break
        try {
          await pending
        } catch {
          // Already surfaced to the initiating caller.
        }
      }
      if (this.started && !this.disposed && !this.timer) {
        this.arm(this.intervalMs)
      }
      return
    }
    try {
      if (this.shouldSkipBackgroundCheck()) {
        return
      }
      await this.executeCheck(false)
    } catch (error) {
      this.options.onError?.(error)
    } finally {
      if (this.started && !this.disposed && !this.timer) {
        this.arm(this.intervalMs)
      }
    }
  }

  private executeCheck(forcePrompt: boolean): Promise<void> {
    if (this.disposed) return Promise.resolve()
    if (this.inFlight) {
      if (!forcePrompt) return this.inFlight
      return this.inFlight.catch(() => {}).then(() => this.executeCheck(true))
    }
    const run = (async () => {
      this.lastCheckAt = this.now()
      const state = await this.options.check()
      if (this.disposed || !isPromptableOnlineUpdate(state)) return
      const version = state.application.version!
      if (!forcePrompt && this.lastPromptedVersion === version) return
      if (this.options.notify(state)) {
        this.lastPromptedVersion = version
      }
    })()
    const tracked = run.finally(() => {
      if (this.inFlight === tracked) this.inFlight = null
    })
    this.inFlight = tracked
    return tracked
  }
}
