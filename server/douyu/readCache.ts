type Entry = { accountId: string; expiresAt: number; value?: unknown; inFlight?: Promise<unknown> }

/** Only public read DTOs enter this cache. Writes always use their original providers. */
export class DouyuReadCache {
  private readonly entries = new Map<string, Entry>()
  constructor(private readonly now: () => number = Date.now) {}

  async read<T>(kind: 'followed' | 'inventory' | 'watch' | 'fans-watch', accountId: string, room: string,
    refresh: boolean | undefined, load: () => Promise<T>): Promise<T> {
    const key = JSON.stringify([kind, accountId, room])
    const cached = this.entries.get(key)
    if (!refresh && cached) {
      if (cached.value !== undefined && this.now() < cached.expiresAt) return structuredClone(cached.value) as T
      // Coalesce concurrent identical reads instead of letting overlapping calls abort each other.
      if (cached.inFlight) return structuredClone(await cached.inFlight) as T
    }
    // Identity also acts as a generation: invalidated/replaced requests cannot repopulate it.
    const entry: Entry = { accountId, expiresAt: 0 }
    if (!this.entries.has(key) && this.entries.size >= 256) this.entries.delete(this.entries.keys().next().value!)
    let work: Promise<T> | undefined
    work = (async () => {
      try {
        const value = await load()
        if (this.entries.get(key) === entry) {
          entry.value = structuredClone(value)
          entry.expiresAt = this.now() + (kind === 'watch' ? 120_000 : 60_000)
        }
        return value
      } catch (error) {
        if (this.entries.get(key) === entry) this.entries.delete(key)
        throw error
      } finally {
        if (entry.inFlight === work) entry.inFlight = undefined
      }
    })()
    entry.inFlight = work
    this.entries.set(key, entry)
    return structuredClone(await work)
  }

  invalidate(accountId?: string): void {
    for (const [key, entry] of this.entries) if (accountId === undefined || entry.accountId === accountId) this.entries.delete(key)
  }
}
