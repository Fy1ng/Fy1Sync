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
  private lastPosition = 0
  private lastAt = 0

  constructor(private readonly writeRate: (rate: number) => void, private readonly account: (seconds: number) => void) {}

  get locked(): boolean { return this.reference !== null }

  recentlyConfirmed(now: number, maxAge: number): boolean {
    return this.reference !== null && now - this.reference.confirmedAt < maxAge
  }

  lock(difference: number, residual: number, now: number): void {
    this.clear()
    this.reference = { difference: difference - residual, confirmedAt: now }
    this.nextProbe = now
  }

  clear(): void {
    this.reference = null
    this.interrupt()
  }

  /** Both players can move on the same source timelines. Discard only pre-move observations. */
  interrupt(): void {
    this.hold()
    this.candidate = null
    this.version++
    this.probing = false
  }

  hold(): void {
    this.largeSince = null
    this.bufferLimitedSince = null
    if (this.rate !== 1) this.writeRate(1)
    this.rate = 1
  }

  /** Return true if a fresh, wide content match is needed. Never seek on clock evidence alone. */
  tick(official: number, commentary: number, now: number, forwardBuffer: number, seekThreshold: number): boolean {
    if (!this.reference) return false
    if (this.rate !== 1) {
      const advanced = official - this.lastPosition, elapsed = (now - this.lastAt) / 1000
      if (advanced > 0 && elapsed > 0 && elapsed < 2 && advanced < elapsed * 1.1 + 0.05) {
        this.account(advanced * (1 / this.rate - 1))
      }
    }
    this.lastPosition = official
    this.lastAt = now
    const residual = official - commentary - this.reference.difference
    if (Math.abs(residual) >= seekThreshold) {
      if (this.rate !== 1) this.writeRate(1)
      this.rate = 1
      this.largeSince ??= now
      return now - this.largeSince >= 500
    }
    this.largeSince = null
    if (now - this.reference.confirmedAt > 30_000) return true
    const deadband = this.rate === 1 ? 0.065 : 0.035
    const bufferLimited = residual < -deadband && forwardBuffer < 0.35
    if (bufferLimited) {
      this.bufferLimitedSince ??= now
      if (now - this.bufferLimitedSince >= 3000) return true
    } else this.bufferLimitedSince = null
    const adjustment = Math.max(-0.04, Math.min(0.04, residual * 0.32))
    const rate = Math.abs(residual) <= deadband || bufferLimited
      ? 1 : Math.round((1 - adjustment) * 1000) / 1000
    if (rate !== this.rate) this.writeRate(rate)
    this.rate = rate
    return false
  }

  async probe(now: number, measure: () => Promise<number | null>, difference: () => number | null): Promise<void> {
    if (!this.reference || this.probing || now < this.nextProbe) return
    this.nextProbe = now + 2000
    this.probing = true
    const version = this.version
    try {
      const residual = await measure()
      if (version !== this.version || !this.reference) return
      const clock = difference()
      if (clock === null || residual === null || !Number.isFinite(residual)) { this.candidate = null; return }
      const observed = clock - residual
      // Require consistent content evidence before accepting a changed source timeline.
      if (Math.abs(observed - this.reference.difference) < 0.055) {
        this.reference.confirmedAt = now
        this.candidate = null
      } else if (this.candidate !== null && Math.abs(observed - this.candidate) < 0.065) {
        this.reference = { difference: (observed + this.candidate) / 2, confirmedAt: now }
        this.candidate = null
      } else this.candidate = observed
    } catch {
      if (version === this.version) this.candidate = null
    } finally {
      if (version === this.version) this.probing = false
    }
  }
}
