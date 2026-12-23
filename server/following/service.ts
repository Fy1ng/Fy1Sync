/**
 * Unified multi-platform following service with short-TTL caching, reference-counted
 * in-flight deduplication, per-request/per-sender cancellation, and opaque avatar proxying.
 */
import type { DouyuFollowedRooms } from '../douyu/insightsTypes'
import type { SearchImageStore } from '../search/imageStore'
import { FeatureApiError } from '../featureApiError'
import type { BrowserCookie, HuyaSendCredentialSnapshot, LoginPlatform, LoginStatus } from '../../electron/cookies'
import type { DouyuAccountsSnapshot } from '../douyu/types'
import {
  FOLLOWING_PLATFORMS,
  isFollowingPlatform,
  type FollowedChannelItem,
  type FollowingChannelStatus,
  type FollowingCoverage,
  type FollowingFeedScope,
  type FollowingListResult,
  type FollowingPlatform,
  type FollowingReadRequest,
  type FollowingSourceSummary,
} from './types'
import type { NetworkContext } from '../networkPolicy'
import type { Resolver } from '../safeFetch'
import type { PlatformHostRouter } from '../../electron/plugins/platformHost'

const CACHE_TTL_MS = 60_000
const MAX_CONCURRENT_READS = 4
const MAX_WAITERS = 16
const REQUEST_ID_RE = /^[A-Za-z0-9:_-]{1,96}$/

interface RawFollowedChannel {
  id: string
  platform: FollowingPlatform
  input: string
  roomId: string
  nickname: string
  title: string
  rawAvatarUrl: string | null
  status: FollowingChannelStatus
  startedAt: number | null
  popularity: number | null
  area?: string
  url: string
}

interface RawFollowingReadResult {
  platform: FollowingPlatform
  accountId?: string
  checkedAt: number
  coverage: FollowingCoverage
  feedScope: FollowingFeedScope
  supportsLiveStatus: boolean
  channels: RawFollowedChannel[]
  notice: string | null
}

export interface FollowingServiceAuthDeps {
  localLoginStatus(): Promise<LoginStatus>
  loginInProgress(platform: LoginPlatform): boolean
  readRevision(platform: LoginPlatform): string
  cookieHeader(platform: 'bilibili' | 'douyin', url: string): Promise<string>
  readHuyaSendCredentials(): Promise<HuyaSendCredentialSnapshot>
  twitchAuthorization(url: string): Promise<string>
  withYoutubeReadOnlyCookies<T>(
    callback: (
      cookies: BrowserCookie[],
      controls: { hasPendingWaiters(): boolean; signal: AbortSignal },
    ) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T>
}

export interface FollowingServiceDouyuDeps {
  listAccounts(): Promise<DouyuAccountsSnapshot>
  readFollowedRooms(accountId: string, refresh: boolean, signal: AbortSignal): Promise<DouyuFollowedRooms>
}

export interface FollowingServiceOptions {
  auth?: FollowingServiceAuthDeps
  douyu?: FollowingServiceDouyuDeps
  images?: Pick<SearchImageStore, 'register'>
  platformHost?: PlatformHostRouter
  fetchImpl?: typeof fetch
  resolve?: Resolver
  networkFor?: (platform: FollowingPlatform) => NetworkContext
  now?: () => number
  /** Offline E2E seam (strictly non-packaged offline mode only). */
  offlineFixture?: {
    isActive?(): boolean
    listSources(): FollowingSourceSummary[]
    read(request: FollowingReadRequest): Promise<FollowingListResult>
  }
}

interface CacheEntry {
  revision: string
  expiresAt: number
  generation: number
  value: RawFollowingReadResult
}

interface SharedFlight {
  platform: FollowingPlatform
  key: string
  revision: string
  generation: number
  controller: AbortController
  waiters: Set<symbol>
  promise: Promise<RawFollowingReadResult>
}

interface ActiveCaller {
  senderId: number
  requestKey: string | null
  controller: AbortController
  releaseFlight?: () => void
}

function toFeatureError(error: unknown): FeatureApiError {
  if (error instanceof FeatureApiError) return error
  const code = (error as { code?: unknown } | null)?.code
  if (code === 'login-required') return new FeatureApiError('following-login-required')
  if (
    code === 'following-login-required'
    || code === 'following-scope-untrusted'
    || code === 'following-unavailable'
    || code === 'following-invalid-data'
    || code === 'following-rate-limited'
    || code === 'account-changed'
    || code === 'account-busy'
    || code === 'cancelled'
    || code === 'verification-required'
    || code === 'busy'
    || code === 'plugin-required'
    || code === 'plugin-host-unavailable'
  ) {
    return new FeatureApiError(code)
  }
  if ((error as { name?: unknown } | null)?.name === 'AbortError') return new FeatureApiError('cancelled')
  return new FeatureApiError('following-unavailable')
}

function douyuAuthFingerprint(snap: DouyuAccountsSnapshot, accountId: string | undefined): string {
  const acc = accountId ? snap.accounts.find(a => a.id === accountId) : undefined
  return `douyu:${snap.revision}:${snap.activeAccountId ?? 'none'}:${accountId ?? 'none'}:${acc?.uid ?? ''}:${acc?.login.loggedIn ? '1' : '0'}`
}

export class FollowingService {
  private readonly lifetime = new AbortController()
  private readonly cache = new Map<string, CacheEntry>()
  /** Latest joinable in-flight read per platform/account key. */
  private readonly sharedFlights = new Map<string, SharedFlight>()
  /** All currently running flights (including superseded refreshes) for concurrency caps and full invalidation. */
  private readonly liveFlights = new Set<SharedFlight>()
  /** Every active caller regardless of whether `requestId` was supplied, so `releaseSender` always cleans up. */
  private readonly activeCallers = new Set<ActiveCaller>()
  /** Optional lookup index for explicit `cancel(requestId, senderId)` calls. */
  private readonly callersByKey = new Map<string, ActiveCaller>()
  private readonly generations = new Map<string, number>()
  private readonly now: () => number
  private readonly releaseOwnerWatcher?: () => void
  private totalWaiters = 0
  private disposed = false

  constructor(private readonly options: FollowingServiceOptions) {
    this.now = options.now ?? Date.now
    if (options.platformHost) {
      this.releaseOwnerWatcher = options.platformHost.onPlatformOwnerChanged(({ platformId, reason }) => {
        if (reason !== 'ready' && reason !== 'boot-activating') {
          this.invalidate(platformId as FollowingPlatform)
        }
      })
    }
  }

  async listSources(): Promise<FollowingSourceSummary[]> {
    if (this.disposed) throw new FeatureApiError('service-closed')
    if (this.options.offlineFixture && (this.options.offlineFixture.isActive?.() ?? true)) {
      return structuredClone(this.options.offlineFixture.listSources())
    }
    const platformHost = this.options.platformHost
    if (!platformHost) return []
    if (platformHost.whenCatalogPrepared) {
      const prep = await platformHost.whenCatalogPrepared(this.lifetime.signal)
      if (this.disposed) throw new FeatureApiError('service-closed')
      if (!prep.ok) {
        throw new FeatureApiError(prep.reason === 'aborted' ? 'cancelled' : 'plugin-host-unavailable')
      }
    }
    const targetPlatforms = platformHost.listFollowingPlatforms()
    const sources: FollowingSourceSummary[] = []
    for (const platform of targetPlatforms) {
      if (!platformHost.isPluginOwned(platform)) continue
      const delegated = await platformHost.getFollowingSourceStatus(platform, this.lifetime.signal)
      if (!delegated.handled) continue
      const st = delegated.status
      sources.push({
        platform: st.platform as FollowingPlatform,
        loggedIn: st.loggedIn,
        busy: st.busy,
        feedScope: st.feedScope,
        supportsLiveStatus: st.supportsLiveStatus,
        ...(st.scopeUntrusted ? { scopeUntrusted: true } : {}),
        ...(st.accountLabel ? { accountLabel: st.accountLabel } : {}),
        ...(st.accounts ? {
          accounts: st.accounts.map(a => ({
            id: a.id,
            label: a.label,
            loggedIn: a.loggedIn,
            active: Boolean(a.active),
          })),
        } : {}),
      })
    }
    return sources
  }

  async read(rawRequest: FollowingReadRequest, senderId = 0): Promise<FollowingListResult> {
    if (this.disposed) throw new FeatureApiError('service-closed')
    if (!rawRequest || typeof rawRequest !== 'object') {
      throw new FeatureApiError('invalid-arguments')
    }
    const rawPlatform = (rawRequest as { platform?: unknown }).platform
    if (typeof rawPlatform !== 'string' || !rawPlatform) {
      throw new FeatureApiError('invalid-arguments')
    }
    const refresh = rawRequest.refresh === true
    const requestId = rawRequest.requestId
    if (requestId !== undefined && (typeof requestId !== 'string' || !REQUEST_ID_RE.test(requestId))) {
      throw new FeatureApiError('invalid-arguments')
    }
    if (rawRequest.accountId !== undefined && (typeof rawRequest.accountId !== 'string' || !/^[A-Za-z0-9-]{1,128}$/.test(rawRequest.accountId))) {
      throw new FeatureApiError('invalid-arguments')
    }

    if (this.options.offlineFixture && (this.options.offlineFixture.isActive?.() ?? true)) {
      if (!isFollowingPlatform(rawPlatform)) {
        throw new FeatureApiError('invalid-arguments')
      }
      return structuredClone(await this.options.offlineFixture.read({
        platform: rawPlatform,
        ...(rawRequest.accountId ? { accountId: rawRequest.accountId } : {}),
        refresh,
        ...(requestId ? { requestId } : {}),
      }))
    }

    if (this.totalWaiters >= MAX_WAITERS) {
      throw new FeatureApiError('busy')
    }

    const callerKey = requestId ? `${senderId}:${requestId}` : null
    if (callerKey && this.callersByKey.has(callerKey)) {
      this.cancel(requestId!, senderId)
    }

    const callerController = new AbortController()
    const callerRecord: ActiveCaller = { senderId, requestKey: callerKey, controller: callerController }
    this.activeCallers.add(callerRecord)
    if (callerKey) this.callersByKey.set(callerKey, callerRecord)
    this.totalWaiters++

    try {
      const callerSignal = AbortSignal.any([this.lifetime.signal, callerController.signal])
      const platformHost = this.options.platformHost
      if (platformHost?.whenCatalogPrepared) {
        const prep = await platformHost.whenCatalogPrepared(callerSignal)
        if (this.disposed) throw new FeatureApiError('service-closed')
        if (callerSignal.aborted) throw new FeatureApiError('cancelled')
        if (!prep.ok) {
          throw new FeatureApiError(prep.reason === 'aborted' ? 'cancelled' : 'plugin-host-unavailable')
        }
      }
      const isPluginFollowing = Boolean(platformHost?.hasPlatform(rawPlatform))
      if (!isFollowingPlatform(rawPlatform) && !isPluginFollowing) {
        throw new FeatureApiError('invalid-arguments')
      }
      const platform = rawPlatform as FollowingPlatform
      if (!platformHost) {
        throw new FeatureApiError('plugin-required')
      }

      const isManagedDouyu = Boolean(platform === 'douyu' && this.options.douyu)
      const hasManagedLogin = Boolean(this.options.auth && isFollowingPlatform(platform) && platform !== 'douyu')
      let effectiveAccountId = rawRequest.accountId
      let douyuSnapBefore: DouyuAccountsSnapshot | null = null
      if (isManagedDouyu) {
        douyuSnapBefore = await this.options.douyu!.listAccounts()
        if (callerSignal.aborted) throw new FeatureApiError('cancelled')
        const activeId = douyuSnapBefore.activeAccountId
        if (rawRequest.accountId && rawRequest.accountId !== activeId) {
          throw new FeatureApiError('account-changed')
        }
        effectiveAccountId = rawRequest.accountId ?? activeId ?? undefined
        const activeAccount = activeId
          ? douyuSnapBefore.accounts.find(acc => acc.id === activeId)
          : undefined
        if (activeAccount?.busy) {
          throw new FeatureApiError('account-busy')
        }
      }
      if (hasManagedLogin && this.options.auth!.loginInProgress(platform)) {
        throw new FeatureApiError('account-busy')
      }

      const authRevision = isManagedDouyu && douyuSnapBefore
        ? douyuAuthFingerprint(douyuSnapBefore, effectiveAccountId)
        : hasManagedLogin
          ? this.options.auth!.readRevision(platform)
          : 'plugin'
      const cacheKey = isManagedDouyu
        ? `douyu:${effectiveAccountId ?? 'none'}`
        : `${platform}:${effectiveAccountId ?? 'default'}`
      const currentGen = this.generations.get(platform) ?? 0
      if (!refresh) {
        const cached = this.cache.get(cacheKey)
        if (cached && cached.generation === currentGen && cached.revision === authRevision && cached.expiresAt > this.now()) {
          return this.materializeResult(cached.value)
        }
      }

      const raw = await this.joinOrStartFlight(
        platformHost,
        platform,
        cacheKey,
        effectiveAccountId,
        authRevision,
        currentGen,
        refresh,
        isManagedDouyu,
        hasManagedLogin,
        callerSignal,
        callerRecord,
      )
      if (callerSignal.aborted) throw new FeatureApiError('cancelled')
      if ((this.generations.get(platform) ?? 0) !== currentGen) {
        throw new FeatureApiError('account-changed')
      }
      if (isManagedDouyu && douyuSnapBefore) {
        const douyuSnapAfter = await this.options.douyu!.listAccounts()
        if (callerSignal.aborted) throw new FeatureApiError('cancelled')
        const activeAfter = douyuSnapAfter.activeAccountId
          ? douyuSnapAfter.accounts.find(acc => acc.id === douyuSnapAfter.activeAccountId)
          : undefined
        if (activeAfter?.busy) throw new FeatureApiError('account-busy')
        if (douyuAuthFingerprint(douyuSnapAfter, effectiveAccountId) !== authRevision) {
          throw new FeatureApiError('account-changed')
        }
      }
      if (hasManagedLogin) {
        if (this.options.auth!.loginInProgress(platform)) throw new FeatureApiError('account-busy')
        if (this.options.auth!.readRevision(platform) !== authRevision) throw new FeatureApiError('account-changed')
      }
      return this.materializeResult(raw)
    } catch (error) {
      throw toFeatureError(error)
    } finally {
      this.totalWaiters = Math.max(0, this.totalWaiters - 1)
      callerRecord.releaseFlight?.()
      this.activeCallers.delete(callerRecord)
      if (callerKey && this.callersByKey.get(callerKey) === callerRecord) {
        this.callersByKey.delete(callerKey)
      }
    }
  }

  cancel(requestId: string, senderId = 0): { cancelled: boolean } {
    if (typeof requestId !== 'string' || !REQUEST_ID_RE.test(requestId)) {
      throw new FeatureApiError('invalid-arguments')
    }
    const key = `${senderId}:${requestId}`
    const caller = this.callersByKey.get(key)
    if (!caller) return { cancelled: false }
    this.callersByKey.delete(key)
    this.activeCallers.delete(caller)
    caller.controller.abort()
    caller.releaseFlight?.()
    return { cancelled: true }
  }

  releaseSender(senderId: number): void {
    for (const caller of [...this.activeCallers]) {
      if (caller.senderId !== senderId) continue
      this.activeCallers.delete(caller)
      if (caller.requestKey && this.callersByKey.get(caller.requestKey) === caller) {
        this.callersByKey.delete(caller.requestKey)
      }
      caller.controller.abort()
      caller.releaseFlight?.()
    }
  }

  invalidate(platform?: FollowingPlatform): void {
    if (platform) {
      this.cache.delete(platform)
      const prefix = `${platform}:`
      for (const key of [...this.cache.keys()]) {
        if (key.startsWith(prefix)) this.cache.delete(key)
      }
      this.generations.set(platform, (this.generations.get(platform) ?? 0) + 1)
      for (const [key, flight] of [...this.sharedFlights.entries()]) {
        if (flight.platform === platform) this.sharedFlights.delete(key)
      }
      for (const flight of [...this.liveFlights]) {
        if (flight.platform !== platform) continue
        this.liveFlights.delete(flight)
        flight.controller.abort()
      }
      return
    }
    this.cache.clear()
    for (const p of new Set<string>([...FOLLOWING_PLATFORMS, ...this.generations.keys()])) {
      this.generations.set(p, (this.generations.get(p) ?? 0) + 1)
    }
    this.sharedFlights.clear()
    for (const flight of [...this.liveFlights]) {
      this.liveFlights.delete(flight)
      flight.controller.abort()
    }
  }

  dispose(): void {
    this.disposed = true
    this.releaseOwnerWatcher?.()
    this.lifetime.abort()
    this.invalidate()
    for (const caller of [...this.activeCallers]) caller.controller.abort()
    this.activeCallers.clear()
    this.callersByKey.clear()
  }

  private async joinOrStartFlight(
    platformHost: PlatformHostRouter,
    platform: FollowingPlatform,
    cacheKey: string,
    effectiveAccountId: string | undefined,
    authRevision: string,
    platformGen: number,
    refresh: boolean,
    isManagedDouyu: boolean,
    hasManagedLogin: boolean,
    callerSignal: AbortSignal,
    callerRecord: ActiveCaller,
  ): Promise<RawFollowingReadResult> {
    let flight = this.sharedFlights.get(cacheKey)
    if (flight && (refresh || flight.revision !== authRevision || flight.generation !== platformGen)) {
      if (flight.revision !== authRevision || flight.generation !== platformGen) {
        this.sharedFlights.delete(cacheKey)
        this.liveFlights.delete(flight)
        flight.controller.abort()
      }
      flight = undefined
    }

    if (!flight) {
      if (this.liveFlights.size >= MAX_CONCURRENT_READS) {
        throw new FeatureApiError('busy')
      }
      const controller = new AbortController()
      const flightSignal = AbortSignal.any([this.lifetime.signal, controller.signal])
      const created: SharedFlight = {
        platform,
        key: cacheKey,
        revision: authRevision,
        generation: platformGen,
        controller,
        waiters: new Set<symbol>(),
        promise: platformHost.readFollowing(platform, {
          ...(effectiveAccountId ? { accountId: effectiveAccountId } : {}),
          refresh,
        }, flightSignal).then(async delegated => {
          if (!delegated.handled) throw new FeatureApiError('plugin-required')
          const r = delegated.result
          const adapted: RawFollowingReadResult = {
            platform: r.platform as FollowingPlatform,
            ...(r.accountId ? { accountId: r.accountId } : {}),
            checkedAt: r.checkedAt,
            coverage: r.coverage,
            feedScope: r.feedScope,
            supportsLiveStatus: r.supportsLiveStatus,
            channels: r.channels.map(ch => ({
              id: ch.id,
              platform: ch.platform as FollowingPlatform,
              input: ch.input,
              roomId: ch.roomId,
              nickname: ch.nickname,
              title: ch.title,
              rawAvatarUrl: ch.rawAvatarUrl ?? null,
              status: ch.status,
              startedAt: ch.startedAt ?? null,
              popularity: ch.popularity ?? null,
              ...(ch.area ? { area: ch.area } : {}),
              url: ch.url ?? ch.input,
            })),
            notice: r.notice ?? null,
          }
          let authStillValid = !this.disposed
            && !flightSignal.aborted
            && (this.generations.get(platform) ?? 0) === platformGen
          if (authStillValid && isManagedDouyu && this.options.douyu) {
            const snapAfter = await this.options.douyu.listAccounts().catch(() => null)
            const activeAfter = snapAfter?.activeAccountId
              ? snapAfter.accounts.find(acc => acc.id === snapAfter.activeAccountId)
              : undefined
            authStillValid = Boolean(snapAfter && !activeAfter?.busy && douyuAuthFingerprint(snapAfter, effectiveAccountId) === authRevision)
          }
          if (authStillValid && hasManagedLogin && this.options.auth) {
            authStillValid = !this.options.auth.loginInProgress(platform as LoginPlatform)
              && this.options.auth.readRevision(platform as LoginPlatform) === authRevision
          }
          if (authStillValid) {
            this.cache.set(cacheKey, {
              revision: authRevision,
              expiresAt: this.now() + CACHE_TTL_MS,
              generation: platformGen,
              value: adapted,
            })
          }
          return adapted
        }).finally(() => {
          this.liveFlights.delete(created)
          if (this.sharedFlights.get(cacheKey) === created) {
            this.sharedFlights.delete(cacheKey)
          }
        }),
      }
      // Prevent unhandled rejection warnings when all waiters cancel before settlement.
      void created.promise.catch(() => undefined)
      this.liveFlights.add(created)
      this.sharedFlights.set(cacheKey, created)
      flight = created
    }

    const token = Symbol('waiter')
    flight.waiters.add(token)
    const activeFlight = flight
    const releaseWaiter = () => {
      if (!activeFlight.waiters.delete(token)) return
      if (activeFlight.waiters.size === 0) {
        if (this.sharedFlights.get(cacheKey) === activeFlight) this.sharedFlights.delete(cacheKey)
        this.liveFlights.delete(activeFlight)
        activeFlight.controller.abort()
      }
    }
    callerRecord.releaseFlight = releaseWaiter

    try {
      return await new Promise<RawFollowingReadResult>((resolve, reject) => {
        if (callerSignal.aborted) {
          releaseWaiter()
          reject(new FeatureApiError('cancelled'))
          return
        }
        const onAbort = () => {
          releaseWaiter()
          reject(new FeatureApiError('cancelled'))
        }
        callerSignal.addEventListener('abort', onAbort, { once: true })
        activeFlight.promise.then(
          value => {
            callerSignal.removeEventListener('abort', onAbort)
            resolve(value)
          },
          error => {
            callerSignal.removeEventListener('abort', onAbort)
            if (!callerSignal.aborted && (activeFlight.controller.signal.aborted || (this.generations.get(platform) ?? 0) !== platformGen)) {
              reject(new FeatureApiError('account-changed'))
              return
            }
            reject(error)
          },
        )
      })
    } finally {
      releaseWaiter()
      callerRecord.releaseFlight = undefined
    }
  }

  /** Re-register preview avatar URLs on every fresh read or cache hit so LRU eviction never breaks images. */
  private materializeResult(raw: RawFollowingReadResult): FollowingListResult {
    const channels: FollowedChannelItem[] = raw.channels.map(item => ({
      id: item.id,
      platform: item.platform,
      input: item.input,
      roomId: item.roomId,
      nickname: item.nickname,
      title: item.title,
      avatarUrl: item.rawAvatarUrl && this.options.images
        ? this.options.images.register(item.platform, item.rawAvatarUrl)
        : null,
      status: item.status,
      startedAt: item.startedAt,
      popularity: item.popularity,
      ...(item.area ? { area: item.area } : {}),
      url: item.url,
    }))
    return {
      platform: raw.platform,
      ...(raw.accountId ? { accountId: raw.accountId } : {}),
      checkedAt: raw.checkedAt,
      coverage: raw.coverage,
      feedScope: raw.feedScope,
      supportsLiveStatus: raw.supportsLiveStatus,
      channels,
      notice: raw.notice,
    }
  }
}
