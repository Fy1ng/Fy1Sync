import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { metadataUserAgent } from '../appIdentity'
import { isProxyConnectFailure } from '../proxyDispatcher'
import { dnsResolver, PinnedDispatcherPool, ProxyError, safeFetch, type Resolver } from '../safeFetch'
import { currentMatches, parseSchedule, ScheduleFormatError } from './parser'
import { isStageSubpagePath, normalizeTournamentPath, queryTournamentTiers, type TournamentTier } from './tiers'
import { cooldownRound, DispatchTurns, LiquipediaCoolingDown, LiquipediaRateLimit, pause, verificationNotBefore, VerificationRoundEnded } from './liquipediaRateLimit'
import { RELAY_MAX_HUYA_ROOMS } from './relayProtocol'
import { channelLinksUrl, eventChannels, matchChannel, matchHuyaRoom, type EventChannels } from './streamChannels'
import type { Cs2ScheduleEvent } from '../../electron/featureContracts'
import type { Cs2Match, Cs2Schedule, StreamTitle, StreamTitleInput } from './types'
import { TeamLogoCache } from './teamLogos'
import { diagnosticDetails } from '../errorDetails'
import { atomicJson, liquipediaConfig, readBounded, readJson, SCHEDULE_UNAVAILABLE as UNAVAILABLE, UPSTREAM_LIMITED } from './metadataIo'
import { scheduleArguments, scheduleFocusArguments, verificationRoundArgument } from './scheduleArguments'
import { StreamTitles } from './streamTitles'

export { PARSE_INTERVAL_MS } from './liquipediaRateLimit'
export { scheduleArguments, scheduleFocusArguments } from './scheduleArguments'
export { streamTitleArguments, titleStage, TITLE_TTL_MS } from './streamTitles'

// Parse the transclusion instead of reusing the shared page parser cache. Individual
// widgets can still return old match data; a fresh API read does not prove fresh scores.
export const SCHEDULE_URL = 'https://liquipedia.net/counterstrike/api.php?' + new URLSearchParams({
  action: 'parse', format: 'json', prop: 'text', title: 'Liquipedia:Matches', text: '{{Liquipedia:Matches}}',
})
export const ATTRIBUTION = '赛程数据来自 Liquipedia（CC-BY-SA 3.0）'
export const SCHEDULE_TTL_MS = 300_000
const ACTIVE_SCHEDULE_TTL_MS = 60_000
const SOON_WINDOW_MS = 15 * 60_000
const RECENT_START_MS = 30 * 60_000
export const TIER_TTL_MS = 24 * 60 * 60_000
export const TIER_NULL_TTL_MS = 6 * 60 * 60_000
export const TIER_RETRY_MS = 300_000
/** An event's channels are read again after a day, or five minutes after a failed read. */
export const CHANNEL_TTL_MS = 24 * 60 * 60_000
export const CHANNEL_RETRY_MS = 300_000
const SCHEDULE_REQUEST_TIMEOUT_MS = 60_000
/** Refused for the 30-second parse quota; `at` is when the quota frees. */
class RateLimited extends Error { constructor(readonly at: number) { super('Liquipedia parse quota') } }

const TIER_CACHE_SCHEMA = 4
const MAX_TIER_CACHE_ENTRIES = 2_000
const MAX_TIER_CACHE_BYTES = 1_500_000
const MAX_CHANNEL_CACHE_ENTRIES = 256
interface CachedSchedule { fetchedAt: number; matches: Cs2Match[]; logoPaths: Map<string, string> }
interface CachedTier { tier: TournamentTier | null; major?: boolean; fetchedAt: number | null; retryAt?: number }
interface CachedTiers { schema: typeof TIER_CACHE_SCHEMA; entries: Record<string, CachedTier> }
interface CachedChannels extends EventChannels { at: number; failed: boolean; errorDetail?: import('../../src/core/errorDetails').ErrorDetails }
const emptyTiers = (): CachedTiers => ({ schema: TIER_CACHE_SCHEMA, entries: Object.create(null) as Record<string, CachedTier> })
interface Dependencies {
  userDataDir: string
  bundledLogoDir?: string
  version: string
  userAgent?: string
  offline?: boolean
  activeScheduleTtlMs?: number
  now?: () => number
  request?: typeof fetch
  resolve?: Resolver
  log?: (message: string) => void
  onEvent?: (event: Cs2ScheduleEvent) => void
  onRefresh?: (schedule: Cs2Schedule) => void
  /** Disable background images in parse-only tests. Production always creates a cache. */
  logos?: TeamLogoCache | null
}

export function isActiveScheduleMatch(match: Cs2Match, now: number): boolean {
  return match.state === 'live' || (match.state === 'upcoming'
    && match.startsAt >= now - RECENT_START_MS && match.startsAt <= now + SOON_WINDOW_MS)
}

/** Persistent schedule payload and path-level tier metadata shared across windows. */
class ScheduleDisk {
  readonly directory: string
  constructor(root: string) { this.directory = join(resolve(root), 'events') }
  load(): CachedSchedule | null {
    try {
      const value = JSON.parse(readBounded(join(this.directory, 'liquipedia.json'))) as { schema?: unknown; fetchedAt?: unknown; payload?: unknown }
      if (value.schema !== 1 || !Number.isSafeInteger(value.fetchedAt) || Number(value.fetchedAt) < 0) return null
      const logoPaths = new Map<string, string>()
      return { fetchedAt: Number(value.fetchedAt), matches: parseSchedule(value.payload, logoPaths), logoPaths }
    } catch { return null }
  }
  save(payload: unknown, fetchedAt: number): void { atomicJson(this.directory, 'liquipedia.json', { schema: 1, fetchedAt, payload }) }
  loadTiers(): CachedTiers {
    const result = emptyTiers()
    try {
      const value = JSON.parse(readBounded(join(this.directory, 'tiers.json'))) as { schema?: unknown; entries?: Record<string, CachedTier> }
      const migratingV3 = value.schema === 3
      if ((value.schema !== TIER_CACHE_SCHEMA && !migratingV3) || !value.entries || typeof value.entries !== 'object' || Array.isArray(value.entries)) return result
      for (const [path, entry] of Object.entries(value.entries)) {
        // Ignore malformed entries independently. Schemas older than v3 are never reused;
        // v3 tiers are kept for fallback display while marked due (fetchedAt: null) so Major metadata backfills immediately.
        if (path.length > 2_000 || normalizeTournamentPath('/counterstrike/' + path.split('/').map(encodeURIComponent).join('/')) !== path
          || !entry || (entry.tier !== null && ![1, 2, 3, 4].includes(entry.tier))
          || (!migratingV3 && entry.major !== undefined && (typeof entry.major !== 'boolean' || (entry.major && entry.tier !== 1)))
          || (entry.fetchedAt !== null && (!Number.isSafeInteger(entry.fetchedAt) || entry.fetchedAt < 0))
          || (entry.retryAt !== undefined && (!Number.isSafeInteger(entry.retryAt) || entry.retryAt < 0))) continue
        result.entries[path] = {
          tier: entry.tier,
          ...(!migratingV3 && entry.major ? { major: true } : {}),
          fetchedAt: migratingV3 ? null : entry.fetchedAt,
          ...(!migratingV3 && entry.retryAt !== undefined ? { retryAt: entry.retryAt } : {}),
        }
      }
    } catch { /* Missing, legacy and damaged caches are rebuilt in the background. */ }
    return result
  }
  saveTiers(entries: Record<string, CachedTier>): void {
    const value = this.loadTiers()
    Object.assign(value.entries, entries)
    const keys = Object.keys(value.entries)
    if (keys.length > MAX_TIER_CACHE_ENTRIES) {
      const sorted = keys.sort((left, right) => {
        const l = value.entries[left]!, r = value.entries[right]!
        return Math.max(l.fetchedAt ?? 0, l.retryAt ?? 0) - Math.max(r.fetchedAt ?? 0, r.retryAt ?? 0)
      })
      for (const old of sorted.slice(0, keys.length - MAX_TIER_CACHE_ENTRIES)) delete value.entries[old]
    }
    // Keep tiers.json comfortably under readBounded's 2MB cap so long-running caches never self-lock.
    if (Buffer.byteLength(JSON.stringify(value)) > MAX_TIER_CACHE_BYTES) {
      const sorted = Object.keys(value.entries).sort((left, right) => {
        const l = value.entries[left]!, r = value.entries[right]!
        return Math.max(l.fetchedAt ?? 0, l.retryAt ?? 0) - Math.max(r.fetchedAt ?? 0, r.retryAt ?? 0)
      })
      while (sorted.length > 0 && Buffer.byteLength(JSON.stringify(value)) > MAX_TIER_CACHE_BYTES) {
        delete value.entries[sorted.shift()!]
      }
    }
    mkdirSync(this.directory, { recursive: true })
    atomicJson(this.directory, 'tiers.json', value)
  }
}

export class EsportsService {
  private readonly now: () => number
  private readonly disk: ScheduleDisk
  private readonly rateLimit: LiquipediaRateLimit
  private readonly turns: DispatchTurns
  private readonly pool = new PinnedDispatcherPool()
  private readonly lifetime = new AbortController()
  private readonly logos: TeamLogoCache | null
  private cache: CachedSchedule | null = null
  private flight: Promise<Cs2Schedule> | undefined
  private tierFlight: Promise<void> | undefined
  private tierTimer: ReturnType<typeof setTimeout> | undefined
  private logoTimer: ReturnType<typeof setInterval> | undefined
  private eventTimer: ReturnType<typeof setTimeout> | undefined
  private refreshTimer: ReturnType<typeof setTimeout> | undefined
  private openedVerificationRound: string | undefined
  private usedVerificationRound: string | undefined
  /** When a parse was last tried, so a failed one waits a whole interval before the next. */
  private attemptedAt = -Infinity
  private lastFailure: { message: string; detail: ReturnType<typeof diagnosticDetails>; failedAt: number; retryAt: number } | null = null
  private lastEventAt = -Infinity
  private readonly pendingEvents = new Set<Cs2ScheduleEvent['data']['type']>()
  private booted = false
  /** The event 赛程 shows, normalized; its crests are fetched right after the live ones. */
  private focus: string | null = null
  private readonly titles: StreamTitles
  /** The channels linked from each event page, by normalized event path, in memory only. */
  private readonly channels = new Map<string, CachedChannels>()
  private readonly channelFlights = new Map<string, Promise<void>>()
  /** Per-wiki-page extlinks cache & in-flight deduplication so sibling stages share parent lookups. */
  private readonly pageChannels = new Map<string, CachedChannels>()
  private readonly pageChannelFlights = new Map<string, Promise<CachedChannels>>()
  constructor(private readonly options: Dependencies) {
    this.now = options.now ?? Date.now
    this.titles = new StreamTitles(options, this.now, this.lifetime.signal, this.pool)
    this.disk = new ScheduleDisk(options.userDataDir)
    this.rateLimit = new LiquipediaRateLimit(options.userDataDir, this.now)
    this.turns = new DispatchTurns(this.rateLimit)
    this.logos = options.logos === undefined ? new TeamLogoCache({ ...options, rateLimit: this.rateLimit, turns: this.turns,
      onUpdated: () => this.notify('logos-updated') }) : options.logos
    if (this.logos && !options.offline) {
      // Recompute the visible time window even while no renderer is reading snapshots.
      this.logoTimer = setInterval(() => this.enqueueLogos(), 30_000)
      this.logoTimer.unref?.()
    }
  }
  private snapshot(error?: string, refreshAt?: number, errorDetail?: unknown, refreshReason?: Cs2Schedule['refreshReason']): Cs2Schedule {
    const now = this.now()
    const cooldown = this.rateLimit.cooldown()
    if (cooldown) {
      error = UPSTREAM_LIMITED
      refreshAt = cooldown.until
      refreshReason = 'upstream-rate-limit'
      errorDetail = { ...diagnosticDetails(errorDetail ?? this.lastFailure?.detail ?? { status: 429 }), status: 429,
        cooldown, ...(cooldown.retryAfter ? { retryAfter: cooldown.retryAfter } : {}) }
    }
    const cached = this.disk.loadTiers()
    const matches = structuredClone(currentMatches(this.cache?.matches ?? [], now))
    if (!this.options.offline) this.updateActiveLogos(matches)
    for (const match of matches) {
      const path = normalizeTournamentPath(match.tournament.url)
      const tierEntry = path === null ? undefined : cached.entries[path]
      match.tournament.tier = tierEntry?.tier ?? null
      if (tierEntry?.major && match.tournament.tier === 1) match.tournament.major = true
      else delete match.tournament.major
      match.tournament.logo = this.logos?.get(this.cache?.logoPaths.get(`${match.id}:event`), false) ?? null
      match.teams.forEach((team, index) => { team.logo = this.logos?.get(this.cache?.logoPaths.get(`${match.id}:${index}`), false) ?? null })
      this.resolveStreams(match, path)
    }
    return { fetchedAt: this.cache?.fetchedAt ?? 0, source: 'liquipedia', attribution: ATTRIBUTION,
      stale: !!error || !this.cache || now - this.cache.fetchedAt >= this.scheduleTtl() || now < this.cache.fetchedAt,
      ...(error ? { error } : {}), ...(errorDetail === undefined ? {} : { errorDetail: diagnosticDetails(errorDetail) }),
      ...(cooldown ? { verification: { round: cooldownRound(cooldown), notBefore: verificationNotBefore(cooldown),
        used: this.usedVerificationRound === cooldownRound(cooldown) } } : {}),
      ...(refreshAt !== undefined ? { refreshAt, ...(refreshReason ? { refreshReason } : {}) } : {}), matches }
  }
  getCs2Schedule(raw?: { refresh?: boolean }): Promise<Cs2Schedule> {
    const args = scheduleArguments(raw)
    this.lifetime.signal.throwIfAborted()
    if (this.flight && !this.rateLimit.cooldown()) return this.flight.then(value => structuredClone(value))
    const fromDisk = this.disk.load()
    if (fromDisk && (!this.cache || fromDisk.fetchedAt > this.cache.fetchedAt)) {
      this.cache = fromDisk
      if (this.lastFailure && fromDisk.fetchedAt > this.lastFailure.failedAt && fromDisk.fetchedAt <= this.now()) this.lastFailure = null
    }
    if (this.options.offline) return Promise.resolve(this.snapshot())
    const first = !this.booted
    this.booted = true
    const cooldown = this.rateLimit.cooldown()
    if (cooldown || (this.lastFailure && this.now() < this.lastFailure.retryAt)) {
      this.scheduleBackgroundRefresh()
      return Promise.resolve(this.snapshot(this.lastFailure?.message, this.lastFailure?.retryAt, this.lastFailure?.detail, 'retry'))
    }
    if (!args?.refresh && this.cache && !this.snapshot().stale) {
      this.scheduleTierRefresh()
      this.scheduleBackgroundRefresh()
      return Promise.resolve(this.snapshot())
    }
    const work = this.startRefresh()
    // Cold starts can paint old data immediately. A later read joins the same refresh.
    if (first && this.cache && !args?.refresh) { void work; return Promise.resolve(this.snapshot()) }
    return work.then(value => structuredClone(value))
  }
  async openLiquipediaVerification(open: () => Promise<void>): Promise<{ opened: true }> {
    const cooldown = this.rateLimit.cooldown()
    await open()
    if (cooldown && this.rateLimit.isVerificationRound(cooldownRound(cooldown))) this.openedVerificationRound = cooldownRound(cooldown)
    return { opened: true }
  }
  refreshCs2ScheduleAfterVerification(raw: { round: string }): Promise<Cs2Schedule> {
    const round = verificationRoundArgument(raw)
    this.lifetime.signal.throwIfAborted()
    if (this.options.offline || this.flight || this.openedVerificationRound !== round || this.usedVerificationRound === round || !this.rateLimit.isVerificationRound(round)) {
      return Promise.resolve({ ...this.snapshot(), verificationResult: 'not-attempted' })
    }
    this.usedVerificationRound = round
    return this.startRefresh(round).then(value => structuredClone(value))
  }
  private startRefresh(round?: string): Promise<Cs2Schedule> {
    const work = this.refresh(round).finally(() => {
      if (this.flight === work) this.flight = undefined
      this.scheduleTierRefresh()
      this.scheduleBackgroundRefresh()
    })
    this.flight = work
    return work
  }
  /** Only an active event being viewed needs minute-level reads; closed sheets keep the background cadence. */
  private scheduleTtl(): number {
    if (!this.focus || !this.cache) return SCHEDULE_TTL_MS
    const now = this.now()
    const activeTtl = this.options.activeScheduleTtlMs
    const active = currentMatches(this.cache.matches, now).some(match =>
      normalizeTournamentPath(match.tournament.url) === this.focus && (activeTtl === undefined
        ? match.state !== 'finished' && match.startsAt <= now + SOON_WINDOW_MS
        : isActiveScheduleMatch(match, now)))
    return active ? activeTtl ?? ACTIVE_SCHEDULE_TTL_MS : SCHEDULE_TTL_MS
  }
  /** Refresh when due after the last fetch or failed try, without changing shared request quotas. */
  private scheduleBackgroundRefresh(): void {
    if (this.lifetime.signal.aborted) return
    clearTimeout(this.refreshTimer)
    if (this.flight) return
    const interval = this.scheduleTtl()
    const last = Math.max(this.cache?.fetchedAt ?? -Infinity, this.attemptedAt)
    // Capped at one interval, so a clock moved backwards cannot push the next read out for hours.
    const now = this.now(), cooldown = this.rateLimit.cooldown()
    const due = cooldown ? cooldown.until - now : this.lastFailure ? Math.max(0, this.lastFailure.retryAt - now)
      : Math.min(interval, Math.max(0, last + interval - now))
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined
      if (!this.lifetime.signal.aborted) void this.getCs2Schedule().catch(() => undefined)
    }, Math.min(due, 2_147_483_647))
    this.refreshTimer.unref?.()
  }
  /**
   * Remember which event 赛程 shows, so its missing crests are fetched next and the channels
   * behind its streams are looked up. Only events on the current schedule count.
   */
  setScheduleFocus(raw: { eventPath: string | null }): { updated: true } {
    const { eventPath } = scheduleFocusArguments(raw, 2_000)
    this.lifetime.signal.throwIfAborted()
    if (this.options.offline) return { updated: true }
    const path = eventPath === null ? null : normalizeTournamentPath(eventPath)
    this.focus = path !== null && this.tournamentPaths().includes(path) ? path : null
    if (this.booted) this.scheduleBackgroundRefresh()
    this.enqueueLogos()
    if (this.focus) this.findChannels(this.focus)
    return { updated: true }
  }
  /**
   * Read which channels an event page links, for its streams that name no video: one plain
   * query in the shared 2-second slot, taking turns with crests as the tier query does. A page
   * that links none (a stage page under the event) passes the look to its parent, at most two
   * levels up. Kept a day; a failed read may be tried again after five minutes.
   */
  private rememberInMap(cache: Map<string, CachedChannels>, path: string, entry: CachedChannels): void {
    cache.delete(path)
    const now = this.now()
    if (cache.size >= MAX_CHANNEL_CACHE_ENTRIES) {
      for (const [key, item] of cache) {
        const ttl = item.failed ? CHANNEL_RETRY_MS : CHANNEL_TTL_MS
        if (now - item.at >= ttl) cache.delete(key)
      }
      while (cache.size >= MAX_CHANNEL_CACHE_ENTRIES) {
        const oldest = cache.keys().next().value
        if (oldest === undefined) break
        cache.delete(oldest)
      }
    }
    cache.set(path, entry)
  }
  private rememberChannels(path: string, entry: CachedChannels): void {
    this.rememberInMap(this.channels, path, entry)
  }
  private fetchPageChannels(page: string): Promise<CachedChannels> {
    const cached = this.pageChannels.get(page), now = this.now()
    if (cached && now >= cached.at && now - cached.at < (cached.failed ? CHANNEL_RETRY_MS : CHANNEL_TTL_MS)) {
      this.pageChannels.delete(page)
      this.pageChannels.set(page, cached)
      return Promise.resolve(cached)
    }
    const existing = this.pageChannelFlights.get(page)
    if (existing) return existing
    const work = this.fetchMetadata(channelLinksUrl(page), 'channel')
      .then(payload => {
        const entry: CachedChannels = { ...eventChannels(payload), at: this.now(), failed: false }
        this.rememberInMap(this.pageChannels, page, entry)
        return entry
      }, error => {
        const entry: CachedChannels = { twitch: [], youtube: [], huya: [], at: this.now(), failed: true, errorDetail: diagnosticDetails(error) }
        if (!this.lifetime.signal.aborted) this.rememberInMap(this.pageChannels, page, entry)
        return entry
      })
      .finally(() => { this.pageChannelFlights.delete(page) })
    this.pageChannelFlights.set(page, work)
    return work
  }
  private findChannels(path: string): void {
    if (this.lifetime.signal.aborted || this.channelFlights.has(path)) return
    const cached = this.channels.get(path), now = this.now()
    if (cached && now >= cached.at && now - cached.at < (cached.failed ? CHANNEL_RETRY_MS : CHANNEL_TTL_MS)) {
      this.channels.delete(path)
      this.channels.set(path, cached)
      return
    }
    const waiting = currentMatches(this.cache?.matches ?? [], now)
      .some(match => normalizeTournamentPath(match.tournament.url) === path && match.streams.length > 0)
    if (!waiting) return
    const work = (async () => {
      let twitch: EventChannels['twitch'] = []
      let youtube: EventChannels['youtube'] = []
      let huya: string[] = []
      let anySucceeded = false
      for (let page = path, depth = 0; ; depth++) {
        const entry = await this.fetchPageChannels(page)
        if (entry.failed) {
          if (anySucceeded) break
          throw entry.errorDetail ?? new Error('Liquipedia stream channel lookup failed')
        }
        anySucceeded = true
        if (!twitch.length && entry.twitch.length) twitch = entry.twitch
        if (!youtube.length && entry.youtube.length) youtube = entry.youtube
        if (!huya.length && entry.huya.length) huya = [...entry.huya]
        const slash = page.lastIndexOf('/')
        const hasMain = twitch.length > 0 || youtube.length > 0
        const climbForHuya = hasMain && huya.length === 0 && isStageSubpagePath(page)
        if ((hasMain && !climbForHuya) || depth >= 2 || slash < 0) break
        page = page.slice(0, slash)
      }
      return { twitch, youtube, huya }
    })().then(found => { this.rememberChannels(path, { ...found, at: this.now(), failed: false }) }, error => {
      if (this.lifetime.signal.aborted) return
      ;(this.options.log ?? console.warn)('Liquipedia stream channel lookup failed')
      this.rememberChannels(path, { twitch: [], youtube: [], huya: [], at: this.now(), failed: true, errorDetail: diagnosticDetails(error) })
    }).finally(() => {
      this.channelFlights.delete(path)
      this.notify('streams-updated')
    })
    this.channelFlights.set(path, work)
  }
  /** Give each stream that names no video its matched channel, or say why it has none yet. */
  private resolveStreams(match: Cs2Match, path: string | null): void {
    const found = path === null ? undefined : this.channels.get(path)
    for (const stream of match.streams) {
      if (stream.url !== null || stream.platform === 'huya') continue
      if (path !== null && (!found || found.failed)) {
        // A failed read being tried again shows as finding, not as failed.
        stream.missing = found && !this.channelFlights.has(path) ? 'failed' : 'finding'
        if (stream.missing === 'failed' && found?.errorDetail) stream.errorDetail = found.errorDetail
        continue
      }
      const channel = found ? matchChannel(stream.entry, found[stream.platform]) : null
      if (channel) Object.assign(stream, { channel: channel.name, url: channel.url, missing: null })
      else stream.missing = 'unmatched'
    }
    if (found && !found.failed && found.huya.length) {
      match.tournament.huyaRooms = found.huya.slice(0, RELAY_MAX_HUYA_ROOMS)
      if (!match.streams.some(stream => stream.platform === 'huya')) {
        const room = matchHuyaRoom(match.streams, found)
        if (room) {
          match.streams.push({
            platform: 'huya',
            entry: room,
            channel: room,
            url: `https://www.huya.com/${room}`,
            missing: null,
            videoId: null,
          })
        }
      }
    } else {
      delete match.tournament.huyaRooms
    }
  }
  private tournamentPaths(): string[] {
    return [...new Set(currentMatches(this.cache?.matches ?? [], this.now())
      .map(match => normalizeTournamentPath(match.tournament.url)).filter((path): path is string => path !== null))]
  }
  private tierDelay(entry: CachedTier | undefined, now: number): number {
    if (!entry) return 0
    if (entry.retryAt !== undefined && now < entry.retryAt) return entry.retryAt - now
    if (entry.fetchedAt === null || now < entry.fetchedAt) return 0
    return Math.max(0, entry.fetchedAt + (entry.tier === null ? TIER_NULL_TTL_MS : TIER_TTL_MS) - now)
  }
  /**
   * Missing crests go live first, then the event 赛程 shows, then other matches still to
   * come, then finished ones. Each image is ranked once, by its most urgent match. Event icons
   * come after every crest: a crest says who plays, an icon only marks the event in the list.
   */
  private enqueueLogos(): void {
    if (this.lifetime.signal.aborted) return
    const matches = currentMatches(this.cache?.matches ?? [], this.now())
    this.updateActiveLogos(matches)
    const band = (match: Cs2Match): number => match.state === 'live' ? 0
      : normalizeTournamentPath(match.tournament.url) === this.focus && this.focus !== null ? 1
        : match.state === 'upcoming' ? 2 : 3
    // currentMatches already orders by start within each state; the band keeps that order.
    const ordered = matches.map((match, index) => ({ match, index }))
      .sort((a, b) => band(a.match) - band(b.match) || a.index - b.index).map(entry => entry.match)
    const paths = this.logoPathsOf(ordered)
    this.logos?.setPriorities(paths)
    for (const path of paths) this.logos?.get(path)
  }
  private updateActiveLogos(matches: Cs2Match[]): void {
    this.logos?.setActivePaths(this.logoPathsOf(matches))
  }
  /** Every crest of these matches in their order, then every event icon in the same order. */
  private logoPathsOf(matches: Cs2Match[]): string[] {
    const crests = matches.flatMap(match => match.teams.map((_team, index) => this.cache?.logoPaths.get(`${match.id}:${index}`)))
    const icons = matches.map(match => this.cache?.logoPaths.get(`${match.id}:event`))
    return [...crests, ...icons].filter((path): path is string => path !== undefined)
  }
  private scheduleTierRefresh(): void {
    if (this.lifetime.signal.aborted) return
    if (this.rateLimit.cooldown()) {
      clearTimeout(this.tierTimer)
      this.tierTimer = undefined
      return
    }
    // Crests never wait for the tier query, even one already in flight: both take the same
    // 2-second quota in turns, and the first crest asked for takes the first slot.
    this.enqueueLogos()
    if (this.tierFlight) return
    clearTimeout(this.tierTimer)
    this.tierTimer = undefined
    const now = this.now(), cached = this.disk.loadTiers(), paths = this.tournamentPaths()
    if (!paths.length) return
    const due = Math.min(...paths.map(path => this.tierDelay(cached.entries[path], now)))
    // Tier queries take only the HTTP quota, independent of the 30-second parse quota.
    this.tierTimer = setTimeout(() => {
      this.tierTimer = undefined
      if (this.flight) return
      const work = this.refreshTiers().catch(() => {
        if (!this.lifetime.signal.aborted) (this.options.log ?? console.warn)('Liquipedia tier cache refresh failed')
      }).finally(() => {
        this.tierFlight = undefined
        // Also re-ranks crests by any tier that just landed.
        this.scheduleTierRefresh()
      })
      this.tierFlight = work
    }, Math.max(this.rateLimit.delay(), due))
    this.tierTimer.unref?.()
  }
  private notify(type: Cs2ScheduleEvent['data']['type']): void {
    if (this.lifetime.signal.aborted || !this.options.onEvent) return
    this.pendingEvents.add(type)
    if (this.eventTimer) return
    const emit = () => {
      this.eventTimer = undefined
      if (this.lifetime.signal.aborted) return
      const next = this.pendingEvents.values().next().value
      if (!next) return
      this.pendingEvents.delete(next)
      this.lastEventAt = this.now()
      try { this.options.onEvent?.({ topic: 'cs2-schedule', data: { type: next } }) } catch { /* An observer cannot invalidate cached metadata. */ }
      if (this.pendingEvents.size) this.notify(this.pendingEvents.values().next().value!)
    }
    const delay = Math.max(0, this.lastEventAt + 2_000 - this.now())
    if (!delay) emit()
    else { this.eventTimer = setTimeout(emit, delay); this.eventTimer.unref?.() }
  }
  /**
   * A parse that only waits for the shared 2-second slot (a crest or tier query just used it)
   * waits it out; one held back by the 30-second parse quota is refused with the time it frees,
   * before any request starts, so the refusal is never mistaken for a network failure.
   */
  private async parseSlot(signal: AbortSignal): Promise<void> {
    for (;;) {
      signal.throwIfAborted()
      this.rateLimit.throwIfCooling()
      // `delay()` is the shared 2-second slot alone; `delay(true)` adds the parse quota.
      const slot = this.rateLimit.delay(), quota = this.rateLimit.delay(true)
      if (quota > slot) throw new RateLimited(this.now() + quota)
      if (slot > 0) { await pause(slot, signal); continue }
      if (this.rateLimit.reserve(true)) return
      // Lost the slot to another window or process: look again rather than spin.
      await pause(25, signal)
    }
  }
  private async fetchMetadata(url: string, kind: 'parse' | 'tier' | 'channel', verification?: { round: string; limited: boolean }): Promise<unknown> {
    if (!verification) this.rateLimit.throwIfCooling()
    const config = liquipediaConfig()
    if (url === SCHEDULE_URL) config.requestTimeoutMs = SCHEDULE_REQUEST_TIMEOUT_MS
    const transport = new AbortController()
    const signal = AbortSignal.any([this.lifetime.signal, transport.signal])
    const timeout = () => setTimeout(() => transport.abort(new DOMException('Metadata request timed out', 'TimeoutError')), config.requestTimeoutMs)
    let timer: ReturnType<typeof setTimeout> | undefined = timeout()
    let startedAt = this.now()
    let dispatched = false
    let slotReserved = false
    let quotaError: RateLimited | LiquipediaCoolingDown | VerificationRoundEnded | undefined
    const observeParse = kind === 'parse' && this.options.onRefresh !== undefined
    const resolveHost = this.options.resolve ?? dnsResolver
    let dnsError: unknown
    const recordLimit = async (response: Response) => {
      if (verification) verification.limited = true
      await this.rateLimit.rateLimited(response.headers.get('retry-after'), signal, response.headers.get('date'))
      this.scheduleBackgroundRefresh()
      this.notify('schedule-updated')
    }
    try {
      const result = await safeFetch(url, config, {
        signal, dispatcherPool: this.pool,
        resolve: observeParse ? async hostname => {
          try { return await resolveHost(hostname) } catch (error) { dnsError = error; throw error }
        } : this.options.resolve,
        headers: { 'User-Agent': this.options.userAgent ?? metadataUserAgent(this.options.version), 'Accept-Encoding': 'gzip', Accept: 'application/json' },
        fetchImpl: async (input, init) => {
          // Reserve immediately before dispatch; slow proxy/DNS decisions cannot bunch requests.
          // Do not charge queue wait time against the HTTP request timeout, and reuse the already-reserved
          // slot when safeFetch falls back across PAC routes after a local proxy connection failure.
          if (!slotReserved) {
            try {
              clearTimeout(timer)
              timer = undefined
              if (verification) {
                if (dispatched) throw new Error('Verification request already dispatched')
                await this.rateLimit.waitForVerification(verification.round, signal)
                signal.throwIfAborted()
                if (!this.rateLimit.isVerificationRound(verification.round)) throw new VerificationRoundEnded()
              } else {
                if (kind === 'parse') await this.parseSlot(signal)
                else await this.turns.wait('tier', signal)
                this.rateLimit.throwIfCooling()
              }
              slotReserved = true
              timer = timeout()
            } catch (error) {
              if (error instanceof RateLimited || error instanceof LiquipediaCoolingDown || error instanceof VerificationRoundEnded) quotaError = error
              throw error
            }
          }
          startedAt = this.now()
          let response: Response
          try {
            response = await (this.options.request ?? fetch)(input, init)
          } catch (error) {
            if (!isProxyConnectFailure(error)) {
              slotReserved = false
              dispatched = true
            }
            throw error
          }
          slotReserved = false
          dispatched = true
          if (response.status === 429) await recordLimit(response)
          return response
        },
      }).catch(error => {
        if (dnsError !== undefined && error instanceof ProxyError && error.reason === 'dns-failed') Object.assign(error, { cause: dnsError })
        throw quotaError ?? error
      })
      try {
        const payload = await readJson(result.response)
        if (!verification) this.rateLimit.succeeded(startedAt)
        return payload
      } catch (error) {
        if (observeParse && result.response.status === 200 && transport.signal.aborted) throw transport.signal.reason
        const upstream = diagnosticDetails(error).upstream
        if (result.response.status !== 429 && upstream && typeof upstream === 'object' && !Array.isArray(upstream)
          && (upstream.code === 'ratelimited' || upstream.code === 'rate-limited')) await recordLimit(result.response)
        throw error
      }
    } finally { clearTimeout(timer) }
  }
  private async refreshTiers(): Promise<void> {
    const cached = this.disk.loadTiers(), now = this.now()
    const paths = this.tournamentPaths().filter(path => this.tierDelay(cached.entries[path], now) === 0)
    if (!paths.length) return
    const result = await queryTournamentTiers(paths, url => this.fetchMetadata(url, 'tier'))
    if (this.lifetime.signal.aborted) return
    const updates: Record<string, CachedTier> = Object.create(null) as Record<string, CachedTier>
    const previous = this.disk.loadTiers()
    let changed = false
    for (const [path, tier] of result.tiers) {
      const major = tier === 1 && result.majors.has(path)
      const prev = previous.entries[path]
      if ((prev?.tier ?? null) !== tier || Boolean(prev?.major) !== major) changed = true
      updates[path] = { tier, ...(major ? { major: true } : {}), fetchedAt: this.now() }
    }
    for (const path of result.failed) {
      const prev = previous.entries[path]
      updates[path] = {
        tier: prev?.tier ?? null,
        ...(prev?.major && prev.tier === 1 ? { major: true } : {}),
        fetchedAt: prev?.fetchedAt ?? null,
        retryAt: this.now() + TIER_RETRY_MS,
      }
    }
    this.disk.saveTiers(updates)
    if (result.failed.length) (this.options.log ?? console.warn)(`Liquipedia tier query failed for ${result.failed.length} tournament paths`)
    if (changed) this.notify('tiers-updated')
  }
  private async refresh(round?: string): Promise<Cs2Schedule> {
    this.attemptedAt = this.now()
    const verification = round ? { round, limited: false } : undefined
    try {
      const payload = await this.fetchMetadata(SCHEDULE_URL, 'parse', verification)
      const logoPaths = new Map<string, string>()
      const matches = parseSchedule(payload, logoPaths,
        selector => (this.options.log ?? console.warn)(`Liquipedia match skipped: ${selector}`)), fetchedAt = this.now()
      const changed = this.cache !== null && JSON.stringify(this.cache.matches) !== JSON.stringify(matches)
      this.disk.save(payload, fetchedAt)
      const verified = round === undefined || await this.rateLimit.succeededVerification(round,
        AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(2_000)]))
      const recovered = this.lastFailure !== null
      if (verified || !this.rateLimit.cooldown()) this.lastFailure = null
      this.cache = { fetchedAt, matches, logoPaths }
      if (changed || recovered || verification) this.notify('schedule-updated')
      const value = this.snapshot()
      this.reportRefresh(value)
      return verification ? { ...value, verificationResult: value.verification ? 'not-attempted' : 'recovered' } : value
    } catch (error) {
      if (this.lifetime.signal.aborted) throw this.lifetime.signal.reason
      if (error instanceof VerificationRoundEnded) return { ...this.snapshot(), verificationResult: 'not-attempted' }
      if (error instanceof RateLimited) {
        if (this.lastFailure) this.lastFailure.retryAt = Math.max(this.lastFailure.retryAt, error.at)
        return this.snapshot(this.lastFailure?.message ?? (this.cache ? undefined : UNAVAILABLE), error.at, this.lastFailure?.detail ?? error, 'parse-quota')
      }
      if (error instanceof ScheduleFormatError) (this.options.log ?? console.warn)(`Liquipedia selector failed: ${error.selector}`)
      const cooldown = this.rateLimit.cooldown()
      const message = cooldown || error instanceof LiquipediaCoolingDown ? UPSTREAM_LIMITED : error instanceof ScheduleFormatError ? error.message : UNAVAILABLE
      this.lastFailure = { message, detail: diagnosticDetails(error), failedAt: this.now(), retryAt: cooldown?.until ?? this.now() + SCHEDULE_TTL_MS }
      this.notify('schedule-updated')
      const value = this.snapshot(message, this.lastFailure.retryAt, error, cooldown ? 'upstream-rate-limit' : 'retry')
      if (!(error instanceof LiquipediaCoolingDown)) this.reportRefresh(value)
      return verification ? { ...value, verificationResult: verification.limited ? 'rate-limited' : 'failed' } : value
    }
  }
  private reportRefresh(schedule: Cs2Schedule): void {
    try { this.options.onRefresh?.(schedule) } catch { /* An observer cannot invalidate cached metadata. */ }
  }
  getStreamTitles(raw: { streams: StreamTitleInput[] }): Promise<StreamTitle[]> {
    return this.titles.get(raw)
  }
  async dispose(): Promise<void> {
    this.lifetime.abort()
    clearTimeout(this.tierTimer)
    clearInterval(this.logoTimer)
    clearTimeout(this.eventTimer)
    clearTimeout(this.refreshTimer)
    this.pendingEvents.clear()
    await this.logos?.dispose()
    await this.pool.dispose()
    await Promise.allSettled([this.flight, this.tierFlight, this.titles.dispose(), ...this.channelFlights.values(), ...this.pageChannelFlights.values()])
    this.channels.clear()
    this.pageChannels.clear()
  }
}
