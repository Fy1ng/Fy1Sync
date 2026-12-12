const DEFAULT_CONFIRM_TIMEOUT_MS = 90_000
const REFILL_GRACE_MS = 10_000

export interface ContinuousSyncOptions {
  confirmTimeoutMs?: number
  canProbeAtRate?: () => boolean
}

export type DriftOutcome = 'drift' | 'stale' | null

/** A verified content match relates the two independent media clocks. */
export class ContinuousSync {
  private reference: { difference: number; confirmedAt: number } | null = null
  private candidate: number | null = null
  private largeSince: number | null = null
  private bufferLimitedSince: number | null = null
  private nextProbe = 0
  private probing = false
  private version = 0
  private rate = 1
  private lastOfficial = 0
  private lastCommentary = 0
  private lastAt = 0
  private hasLast = false
  private nudgeEndedAt = -Infinity
  private readonly confirmTimeoutMs: number
  private readonly canProbeAtRate: () => boolean

  constructor(
    private readonly writeRate: (rate: number) => void,
    private readonly account: (seconds: number) => void,
    options: ContinuousSyncOptions = {},
  ) {
    this.confirmTimeoutMs = options.confirmTimeoutMs ?? DEFAULT_CONFIRM_TIMEOUT_MS
    this.canProbeAtRate = options.canProbeAtRate ?? (() => true)
  }

  get locked(): boolean { return this.reference !== null }

  recentlyConfirmed(now: number, maxAge: number): boolean {
    return this.reference !== null && now - this.reference.confirmedAt < maxAge
  }

  unconfirmedMs(now: number): number {
    return this.reference ? Math.max(0, now - this.reference.confirmedAt) : 0
  }

  lock(difference: number, residual: number, now: number): void {
    this.clear()
    this.reference = { difference: difference - residual, confirmedAt: now }
    this.nextProbe = now
  }

  clear(): void {
    this.reference = null
    this.nudgeEndedAt = -Infinity
    this.interrupt()
  }

  /** Both players can move on the same source timelines. Discard only pre-move observations. */
  interrupt(): void {
    this.hold()
    this.hasLast = false
    this.candidate = null
    this.version++
    this.probing = false
  }

  hold(): void {
    this.largeSince = null
    this.bufferLimitedSince = null
    if (this.rate !== 1) {
      this.writeRate(1)
      if (!this.canProbeAtRate()) this.nudgeEndedAt = this.lastAt
    }
    this.rate = 1
  }

  /** Return why a fresh, wide content match is needed, or null. Never seek on clock evidence alone. */
  tick(official: number, commentary: number, now: number, forwardBuffer: number, seekThreshold: number): DriftOutcome {
    if (!this.reference) return null
    const canProbe = this.canProbeAtRate()
    const elapsedMs = this.hasLast ? Math.max(0, Math.min(2000, now - this.lastAt)) : 0
    if (this.hasLast) {
      const elapsed = (now - this.lastAt) / 1000
      const dOfficial = official - this.lastOfficial
      const dCommentary = commentary - this.lastCommentary
      const maxAdvance = elapsed * 1.3 + 0.2
      if (
        elapsed > 0 && elapsed < 10
        && dOfficial >= -0.05 && dOfficial <= maxAdvance
        && dCommentary >= -0.05 && dCommentary <= maxAdvance
      ) {
        const delta = dCommentary - dOfficial
        if (Math.abs(delta) >= 1e-6) this.account(delta)
      }
    }
    if (this.rate !== 1 && !canProbe && elapsedMs > 0) {
      this.reference.confirmedAt = Math.min(now, this.reference.confirmedAt + elapsedMs)
    }
    this.lastOfficial = official
    this.lastCommentary = commentary
    this.lastAt = now
    this.hasLast = true
    const residual = official - commentary - this.reference.difference
    if (Math.abs(residual) >= seekThreshold) {
      if (this.rate !== 1) this.writeRate(1)
      this.rate = 1
      this.largeSince ??= now
      return now - this.largeSince >= 500 ? 'drift' : null
    }
    this.largeSince = null
    const inRefillGrace = !canProbe && (this.rate !== 1 || now - this.nudgeEndedAt < REFILL_GRACE_MS)
    if (!inRefillGrace && now - this.reference.confirmedAt > this.confirmTimeoutMs) return 'stale'
    const deadband = this.rate === 1 ? 0.065 : 0.035
    const bufferLimited = residual < -deadband && forwardBuffer < 0.35
    if (bufferLimited) {
      this.bufferLimitedSince ??= now
      if (now - this.bufferLimitedSince >= 3000) return 'drift'
    } else this.bufferLimitedSince = null
    const adjustment = Math.max(-0.04, Math.min(0.04, residual * 0.32))
    const rate = Math.abs(residual) <= deadband || bufferLimited
      ? 1 : Math.round((1 - adjustment) * 1000) / 1000
    if (rate !== this.rate) {
      this.writeRate(rate)
      if (rate === 1 && !canProbe) this.nudgeEndedAt = now
    }
    this.rate = rate
    return null
  }

  async probe(
    now: number,
    measure: () => Promise<number | null>,
    difference: () => number | null,
    finishNow: () => number = () => now,
  ): Promise<boolean> {
    if (!this.reference || this.probing || now < this.nextProbe || (this.rate !== 1 && !this.canProbeAtRate())) return false
    this.nextProbe = now + 2000
    this.probing = true
    const version = this.version
    try {
      const residual = await measure()
      if (version !== this.version || !this.reference) return false
      const clock = difference()
      if (clock === null || residual === null || !Number.isFinite(residual)) { this.candidate = null; return false }
      const observed = clock - residual
      const confirmedAt = finishNow()
      // Require consistent content evidence before accepting a changed source timeline.
      if (Math.abs(observed - this.reference.difference) < 0.055) {
        this.reference.confirmedAt = confirmedAt
        this.candidate = null
        return this.rate === 1 && Math.abs(residual) <= 0.15
      } else if (this.candidate !== null && Math.abs(observed - this.candidate) < 0.065) {
        this.reference = { difference: (observed + this.candidate) / 2, confirmedAt }
        this.candidate = null
      } else this.candidate = observed
      return false
    } catch {
      if (version === this.version) this.candidate = null
      return false
    } finally {
      if (version === this.version) this.probing = false
    }
  }
}
