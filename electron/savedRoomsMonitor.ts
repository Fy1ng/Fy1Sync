import type { SavedRoom, SavedRoomLiveEvent, SavedRoomMetadata } from './featureContracts'
import { SavedRoomsError, type SavedRoomsStore } from './savedRooms'
import { savedRoomCanonicalKey, savedRoomTarget } from '../src/core/savedRoomIdentity'

export type RoomMetadataCollector = (room: SavedRoom, signal: AbortSignal) => Promise<SavedRoomMetadata>
const INTERVAL = 60_000
const MANUAL_INTERVAL = 15_000
const LIVE_SNAPSHOT_MAX_AGE = 10 * 60_000
const LIVE_COOLDOWN = 3 * 60_000

/** Main owns polling independently of every window and panel. */
export class SavedRoomsMonitor {
  private readonly lifetime = new AbortController()
  private readonly flights = new Map<string, Promise<void>>()
  private readonly nextAt = new Map<string, number>()
  private readonly failures = new Map<string, number>()
  private readonly lastLiveAt = new Map<string, number>()
  private readonly lastLiveStartedAt = new Map<string, number>()
  private timer?: ReturnType<typeof setTimeout>
  private pumpTimer?: ReturnType<typeof setTimeout>
  private flushTimer?: ReturnType<typeof setTimeout>
  private lastRequestAt = -Infinity
  private running = 0
  private panelOpen = false
  private scheduleGen = 0
  private readonly pending = new Map<string, { room: SavedRoom; run: () => void }>()

  constructor(private readonly options: {
    store: SavedRoomsStore
    collect: RoomMetadataCollector
    changed: (rooms: SavedRoom[]) => void
    live?: (event: SavedRoomLiveEvent) => void
    noticesEnabled?: () => boolean
    waitReady?: (signal: AbortSignal) => Promise<void | { readonly ok: boolean; readonly reason?: string; readonly message?: string }>
    now?: () => number
    enabled?: boolean
    intervalMs?: number
  }) {
    for (const room of this.options.store.peek()) {
      if (room.metadata?.status === 'live' && room.metadata.startTimeSource === 'platform' && room.metadata.lastStartedAt !== null) {
        const key = this.key(room)
        this.lastLiveStartedAt.set(key, room.metadata.lastStartedAt)
      }
    }
  }

  start(): void {
    if (this.options.waitReady) {
      void this.options.waitReady(this.lifetime.signal).then(res => {
        if (this.lifetime.signal.aborted) return
        if (res && res.ok === false) {
          // Fail closed on timeout/failed catalog: never collect() on incomplete platform ownership.
          // For transient startup timeout, retry scheduling later; failed catalog stays idle until recovered.
          if (res.reason === 'timeout') {
            this.schedule(Math.min(this.options.intervalMs ?? INTERVAL, 5_000))
          }
          return
        }
        this.schedule(1_000)
      }, () => {})
      return
    }
    this.schedule(1_000)
  }

  setPanelOpen(open: boolean): void {
    if (this.panelOpen === open) return
    this.panelOpen = open
    this.schedule(0)
  }

  changed(): void {
    this.options.changed(this.options.store.list())
    this.schedule(0)
  }

  /** Reset backoff timers for a platform when its plugin is installed/re-enabled so monitoring resumes promptly. */
  resumePlatform(platform: string): void {
    if (this.lifetime.signal.aborted) return
    let touched = false
    for (const room of this.options.store.peek()) {
      if (room.platform !== platform) continue
      const key = this.key(room)
      this.nextAt.set(key, 0)
      this.failures.delete(key)
      touched = true
    }
    if (touched) this.schedule(0)
  }

  async refresh(args?: { id?: string }, automatic = false): Promise<SavedRoom[]> {
    return (await this.refreshInternal(args, automatic)).rooms
  }

  private async refreshInternal(
    args?: { id?: string },
    automatic = false,
  ): Promise<{ rooms: SavedRoom[]; blockedReason: 'failed' | 'timeout' | 'aborted' | null }> {
    if (this.lifetime.signal.aborted) {
      return { rooms: this.options.store.list(), blockedReason: 'aborted' }
    }
    if (this.options.waitReady) {
      const res = await this.options.waitReady(this.lifetime.signal)
      if (this.lifetime.signal.aborted) {
        return { rooms: this.options.store.list(), blockedReason: 'aborted' }
      }
      if (res && res.ok === false) {
        // Skip this refresh cycle cleanly without touching collect() or persisting false failures.
        const blockedReason: 'failed' | 'timeout' | 'aborted' =
          res.reason === 'timeout' ? 'timeout'
          : res.reason === 'aborted' ? 'aborted'
          : 'failed'
        return { rooms: this.options.store.list(), blockedReason }
      }
    }
    const currentRooms = this.options.store.peek()
    const matching = args?.id === undefined ? currentRooms : currentRooms.filter(room => room.id === args.id)
    if (args?.id && !matching.length) throw new SavedRoomsError('invalid-arguments')
    const rooms = automatic
      ? matching.filter(room => this.isAutoPollable(room))
      : matching.filter(room => room.platform !== 'direct')
    const now = this.now()
    const interval = this.options.intervalMs ?? INTERVAL
    await Promise.all(rooms.map(room => {
      const key = this.key(room)
      const existing = this.flights.get(key)
      if (existing) return existing
      const dueAt = this.nextAt.get(key) ?? (room.lastAttemptAt === undefined ? 0 : room.lastAttemptAt + interval)
      if (automatic ? dueAt > now : now - (room.lastAttemptAt ?? -Infinity) < MANUAL_INTERVAL) return
      if (this.options.enabled === false) return
      return this.enqueue(key, structuredClone(room))
    }))
    await this.flushStore()
    return { rooms: this.options.store.list(), blockedReason: null }
  }

  dispose(): void {
    this.lifetime.abort()
    this.scheduleGen++
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined }
    if (this.pumpTimer) { clearTimeout(this.pumpTimer); this.pumpTimer = undefined }
    if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = undefined }
    // Settle queued jobs so in-flight IPC and shutdown never wait on a discarded queue.
    for (const item of this.pending.values()) item.run()
    this.pending.clear()
    void this.flushStore()
  }

  private isAutoPollable(room: SavedRoom): boolean {
    if (room.platform === 'direct') return false
    if (this.panelOpen) return true
    if (this.options.noticesEnabled && !this.options.noticesEnabled()) return false
    return room.notify === true
  }

  private key(room: SavedRoom): string { return savedRoomCanonicalKey(room) }
  private now(): number { return (this.options.now ?? Date.now)() }

  private enqueue(key: string, room: SavedRoom): Promise<void> {
    let release!: () => void
    const completion = new Promise<void>(resolve => { release = resolve })
    const flight = completion.finally(() => {
      this.flights.delete(key)
      this.pump()
      if (this.running === 0 && this.pending.size === 0) this.scheduleFlush()
      // The schedule may have skipped this room while its request was in flight.
      this.schedule()
    })
    this.flights.set(key, flight)
    this.pending.set(key, { room, run: () => {
      if (this.lifetime.signal.aborted) { release(); return }
      this.running++
      void this.collect(key, room).finally(() => { this.running--; release() })
    } })
    this.pump()
    return flight
  }

  private pump(): void {
    if (this.lifetime.signal.aborted || this.running >= 2 || !this.pending.size || this.pumpTimer) return
    const delay = Math.max(0, this.lastRequestAt + 500 - this.now())
    if (delay > 0) {
      this.pumpTimer = setTimeout(() => { this.pumpTimer = undefined; this.pump() }, delay)
      this.pumpTimer.unref?.()
      return
    }
    for (const [key, item] of this.pending) {
      this.pending.delete(key)
      this.lastRequestAt = this.now()
      item.run()
      break
    }
    this.pump()
  }

  private scheduleFlush(): void {
    if (this.flushTimer || this.lifetime.signal.aborted) return
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined
      void this.flushStore()
    }, 50)
    this.flushTimer.unref?.()
  }

  private async flushStore(): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = undefined
    }
    try { await this.options.store.flush() }
    catch { /* Persistence failures must not discard the in-memory last good snapshot. */ }
  }

  private async collect(key: string, room: SavedRoom): Promise<void> {
    const attemptedAt = this.now()
    const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(25_000)])
    try {
      // Providers also receive the signal. The race bounds providers that ignore cancellation.
      const result = await new Promise<SavedRoomMetadata>((resolve, reject) => {
        const abort = () => reject(new Error('Metadata request cancelled'))
        signal.addEventListener('abort', abort, { once: true })
        Promise.resolve().then(() => this.options.collect(room, signal)).then(resolve, reject)
          .finally(() => signal.removeEventListener('abort', abort))
        if (signal.aborted) abort()
      })
      if (signal.aborted) throw new Error('Metadata request cancelled')
      const rooms = this.options.store.peek().filter(item => this.key(item) === key)
      const observedAt = this.now()
      let pastCooldown = false, recentEdge = false, sameBroadcast = false
      if (result.status === 'live') {
        const canonical = this.key({ ...room, metadata: result })
        const lastLive = Math.max(this.lastLiveAt.get(key) ?? -Infinity, this.lastLiveAt.get(canonical) ?? -Infinity)
        pastCooldown = observedAt - lastLive > LIVE_COOLDOWN
        this.lastLiveAt.set(key, observedAt)
        this.lastLiveAt.set(canonical, observedAt)
        const platformStart = result.startTimeSource === 'platform' ? result.lastStartedAt : null
        if (platformStart !== null) {
          sameBroadcast = this.lastLiveStartedAt.get(key) === platformStart || this.lastLiveStartedAt.get(canonical) === platformStart
          this.lastLiveStartedAt.set(key, platformStart)
          this.lastLiveStartedAt.set(canonical, platformStart)
        }
      }
      // A returned platform start time wins. Otherwise retain the known broadcast start,
      // and record a new observation only after a confirmed offline/replay -> live edge.
      for (const current of rooms) {
        const previous = current.metadata
        const snapshot = { ...result }
        const newBroadcast = snapshot.status === 'live' && (previous?.status === 'offline' || previous?.status === 'replay')
        if (newBroadcast && observedAt - previous.collectedAt <= LIVE_SNAPSHOT_MAX_AGE) recentEdge = true
        if (snapshot.lastStartedAt === null) {
          snapshot.lastStartedAt = newBroadcast ? snapshot.collectedAt : previous?.lastStartedAt ?? (snapshot.status === 'live' ? snapshot.collectedAt : null)
          snapshot.startTimeSource = newBroadcast || (!previous?.lastStartedAt && snapshot.lastStartedAt !== null) ? 'observed' : previous?.startTimeSource ?? null
        }
        this.options.store.recordAttempt(current.id, attemptedAt, snapshot, { deferPersist: true })
      }
      this.failures.delete(key)
      this.nextAt.set(key, this.now() + (this.options.intervalMs ?? INTERVAL))
      const favorite = !sameBroadcast && pastCooldown && recentEdge
        && [...rooms].sort((left, right) => right.savedAt - left.savedAt).find(item => item.notify === true)
      if (favorite) {
        try { this.options.live?.({ id: favorite.id, platform: favorite.platform, name: result.nickname || favorite.label,
          title: result.title, avatarUrl: result.avatarUrl, url: savedRoomTarget({ ...favorite, metadata: result }), at: observedAt }) }
        catch { /* Notification failures do not invalidate a successful collection. */ }
      }
    } catch {
      if (this.lifetime.signal.aborted) return
      const failures = (this.failures.get(key) ?? 0) + 1
      this.failures.set(key, failures)
      this.nextAt.set(key, this.now() + Math.min(300_000, INTERVAL * 2 ** Math.min(failures - 1, 3)))
      for (const current of this.options.store.peek().filter(item => this.key(item) === key)) {
        try { this.options.store.recordAttempt(current.id, attemptedAt, current.metadata ? '更新失败，显示上次信息' : '暂未获取直播状态，可稍后刷新', { deferPersist: true }) }
        catch { /* Persistence failures must not discard the in-memory last good snapshot. */ }
      }
    } finally {
      if (!this.lifetime.signal.aborted) this.options.changed(this.options.store.list())
    }
  }

  private schedule(minDelay = 0): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    const gen = ++this.scheduleGen
    if (this.lifetime.signal.aborted || this.options.enabled === false) return
    const pollable = this.options.store.peek().filter(room => this.isAutoPollable(room))
    if (!pollable.length) return
    const now = this.now()
    const interval = this.options.intervalMs ?? INTERVAL
    let earliestDue = Infinity
    for (const room of pollable) {
      const key = this.key(room)
      if (this.flights.has(key)) continue
      const dueAt = this.nextAt.get(key) ?? (room.lastAttemptAt === undefined ? 0 : room.lastAttemptAt + interval)
      if (dueAt < earliestDue) earliestDue = dueAt
    }
    if (!Number.isFinite(earliestDue)) return
    const delay = Math.max(minDelay, earliestDue - now)
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.refreshInternal(undefined, true).then(
        ({ blockedReason }) => {
          if (this.scheduleGen !== gen || this.lifetime.signal.aborted) return
          if (blockedReason === 'failed' || blockedReason === 'aborted') {
            // Stay idle without spinning on 0ms timers until recovered or explicitly triggered again.
            return
          }
          if (blockedReason === 'timeout') {
            this.schedule(Math.min(this.options.intervalMs ?? INTERVAL, 5_000))
            return
          }
          this.schedule()
        },
        () => {
          if (this.scheduleGen === gen && !this.lifetime.signal.aborted) this.schedule()
        },
      )
    }, delay)
    this.timer.unref?.()
  }
}
