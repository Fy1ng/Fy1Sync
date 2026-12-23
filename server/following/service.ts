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
  FollowingReadError,
  MAX_FOLLOWING_CHANNELS,
  readBilibiliFollowing,
  readDouyinFollowing,
  readHuyaFollowing,
  readTwitchFollowing,
  readYoutubeFollowing,
  type RawFollowedChannel,
  type RawFollowingReadResult,
} from './readers'
import {
  FOLLOWING_PLATFORMS,
  isFollowingPlatform,
  type FollowedChannelItem,
  type FollowingAccountSummary,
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
  builtinPlatformsEnabled?: boolean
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
  if (error instanceof FollowingReadError) return new FeatureApiError(error.code)
  const code = (error as { code?: unknown } | null)?.code
  if (code === 'login-required') return new FeatureApiError('following-login-required')
  if (code === 'account-changed' || code === 'account-busy' || code === 'cancelled' || code === 'verification-required' || code === 'busy') {
    return new FeatureApiError(code)
  }
  if ((error as { name?: unknown } | null)?.name === 'AbortError') return new FeatureApiError('cancelled')
  return new FeatureApiError('following-unavailable')
}

function adaptDouyuFollowedRooms(raw: DouyuFollowedRooms): RawFollowingReadResult {
  const truncated = raw.rooms.length > MAX_FOLLOWING_CHANNELS
  const limited = truncated ? raw.rooms.slice(0, MAX_FOLLOWING_CHANNELS) : raw.rooms
  const channels: RawFollowedChannel[] = limited.map(item => ({
    id: item.room,
    platform: 'douyu',
    input: `https://www.douyu.com/${item.room}`,
    roomId: item.room,
    nickname: item.nickname || `房间 ${item.room}`,
    title: item.roomName,
    rawAvatarUrl: null,
    status: item.live === true ? (item.replay === true ? 'replay' : 'live') : item.live === false ? 'offline' : 'unknown',
    startedAt: item.startedAt,
    popularity: item.popularity,
    url: item.url,
  }))
  const coverage = raw.coverage === 'partial' || truncated ? 'partial' : 'all-pages'
  const notice = raw.reason
    ?? (truncated ? `关注列表超过单次读取上限（${MAX_FOLLOWING_CHANNELS} 个），已显示前 ${MAX_FOLLOWING_CHANNELS} 个直播间` : null)
  return {
    platform: 'douyu',
    accountId: raw.accountId,
    checkedAt: raw.checkedAt,
    coverage,
    feedScope: 'all',
    supportsLiveStatus: true,
    channels,
    notice,
  }
}

export class FollowingService {
  private readonly lifetime = new AbortController()
  private readonly cache = new Map<string, CacheEntry>()
  /** Latest joinable in-flight read per platform key. */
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
    if (platformHost?.whenCatalogPrepared) {
      const prep = await platformHost.whenCatalogPrepared(this.lifetime.signal)
      if (this.disposed) throw new FeatureApiError('service-closed')
      if (!prep.ok) {
        throw new FeatureApiError(prep.reason === 'aborted' ? 'cancelled' : 'plugin-host-unavailable')
      }
    }
    const builtinEnabled = this.options.builtinPlatformsEnabled ?? platformHost?.builtinPlatformsEnabled ?? false
    const targetPlatforms: string[] = platformHost
      ? platformHost.listFollowingPlatforms()
      : (builtinEnabled ? [...FOLLOWING_PLATFORMS] : [])

    const [loginStatus, douyuSnapshot] = await Promise.all([
      this.options.auth?.localLoginStatus().catch(() => null) ?? Promise.resolve(null),
      this.options.douyu?.listAccounts().catch(() => null) ?? Promise.resolve(null),
    ])

    const sources: FollowingSourceSummary[] = []
    for (const platform of targetPlatforms) {
      if (platformHost?.isPluginOwned(platform)) {
        const delegated = await platformHost.getFollowingSourceStatus(platform, this.lifetime.signal)
        if (delegated.handled) {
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
          continue
        }
      }
      if (!builtinEnabled || !isFollowingPlatform(platform)) continue
      if (platform === 'douyu') {
        const accounts: FollowingAccountSummary[] = (douyuSnapshot?.accounts ?? []).map(acc => ({
          id: acc.id,
          label: acc.label,
          loggedIn: acc.login.loggedIn,
          active: acc.id === douyuSnapshot?.activeAccountId,
        }))
        const active = accounts.find(acc => acc.active)
        sources.push({
          platform: 'douyu',
          loggedIn: Boolean(active?.loggedIn),
          busy: Boolean(douyuSnapshot?.accounts.find(acc => acc.id === douyuSnapshot.activeAccountId)?.busy),
          feedScope: 'all',
          supportsLiveStatus: true,
          ...(active?.label ? { accountLabel: active.label } : {}),
          accounts,
        })
        continue
      }

      const st = loginStatus?.[platform]
      const busy = this.options.auth?.loginInProgress(platform) ?? false
      const loggedIn = Boolean(st?.loggedIn)
      const scopeUntrusted = platform === 'huya' && loggedIn && st?.missingCredentialFields?.includes('cookie_scope') === true
      sources.push({
        platform,
        loggedIn,
        busy,
        feedScope: platform === 'douyin' ? 'live-only' : 'all',
        supportsLiveStatus: platform !== 'youtube',
        ...(scopeUntrusted ? { scopeUntrusted: true } : {}),
        ...(st?.nickname ? { accountLabel: st.nickname } : {}),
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
      const builtinEnabled = this.options.builtinPlatformsEnabled ?? platformHost?.builtinPlatformsEnabled ?? false

      if (platformHost && (platformHost.isPluginOwned(platform) || !builtinEnabled)) {
        const isManagedDouyu = Boolean(platform === 'douyu' && this.options.douyu)
        const hasManagedLogin = Boolean(this.options.auth && isFollowingPlatform(platform) && platform !== 'douyu')
        const douyuAuthFingerprint = (snap: DouyuAccountsSnapshot, accountId: string | undefined): string => {
          const acc = accountId ? snap.accounts.find(a => a.id === accountId) : undefined
          return `douyu:${snap.revision}:${snap.activeAccountId ?? 'none'}:${accountId ?? 'none'}:${acc?.uid ?? ''}:${acc?.login.loggedIn ? '1' : '0'}`
        }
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
        const flightController = new AbortController()
        const trackedFlight: SharedFlight = {
          key: platform,
          revision: authRevision,
          generation: currentGen,
          controller: flightController,
          waiters: new Set(),
          promise: Promise.resolve({} as RawFollowingReadResult),
        }
        this.liveFlights.add(trackedFlight)
        const combinedSignal = AbortSignal.any([callerSignal, flightController.signal])
        let delegated: Awaited<ReturnType<PlatformHostRouter['readFollowing']>>
        try {
          delegated = await platformHost.readFollowing(platform, {
            ...(effectiveAccountId ? { accountId: effectiveAccountId } : {}),
            refresh,
          }, combinedSignal)
        } catch (error) {
          if (!callerSignal.aborted && (flightController.signal.aborted || (this.generations.get(platform) ?? 0) !== currentGen)) {
            throw new FeatureApiError('account-changed')
          }
          throw error
        } finally {
          this.liveFlights.delete(trackedFlight)
        }
        if (callerSignal.aborted) throw new FeatureApiError('cancelled')
        if (flightController.signal.aborted || (this.generations.get(platform) ?? 0) !== currentGen) {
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
        if (delegated.handled) {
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
          if ((this.generations.get(platform) ?? 0) === currentGen) {
            this.cache.set(cacheKey, {
              revision: authRevision,
              expiresAt: this.now() + CACHE_TTL_MS,
              generation: currentGen,
              value: adapted,
            })
          }
          return this.materializeResult(adapted)
        }
      }
      if (!builtinEnabled) {
        throw new FeatureApiError('plugin-required')
      }

      if (platform === 'douyu') {
        platformHost?.recordBuiltinCall('douyu', 'following')
        const result = await this.readDouyu(rawRequest.accountId, refresh, callerSignal)
        return this.materializeResult(result)
      }

      if (!this.options.auth) throw new FeatureApiError('not-available')
      if (this.options.auth.loginInProgress(platform)) throw new FeatureApiError('account-busy')

      const revision = this.options.auth.readRevision(platform)
      const cacheKey = platform
      if (!refresh) {
        const cached = this.cache.get(cacheKey)
        if (cached && cached.revision === revision && cached.expiresAt > this.now()) {
          return this.materializeResult(cached.value)
        }
      }

      const raw = await this.joinOrStartFlight(platform, cacheKey, revision, refresh, callerSignal, callerRecord)
      if (callerSignal.aborted) throw new FeatureApiError('cancelled')
      if (this.options.auth.loginInProgress(platform)) throw new FeatureApiError('account-busy')
      if (this.options.auth.readRevision(platform) !== revision) throw new FeatureApiError('account-changed')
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
      this.sharedFlights.delete(platform)
      for (const flight of [...this.liveFlights]) {
        if (flight.key !== platform) continue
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

  private async readDouyu(requestedAccountId: string | undefined, refresh: boolean, signal: AbortSignal): Promise<RawFollowingReadResult> {
    if (!this.options.douyu) throw new FeatureApiError('not-available')
    const snapshot = await this.options.douyu.listAccounts()
    if (signal.aborted) throw new FeatureApiError('cancelled')
    const activeId = snapshot.activeAccountId
    if (!activeId) throw new FeatureApiError('following-login-required')
    if (requestedAccountId && requestedAccountId !== activeId) {
      throw new FeatureApiError('account-changed')
    }
    const activeAccount = snapshot.accounts.find(acc => acc.id === activeId)
    if (!activeAccount?.login.loggedIn) throw new FeatureApiError('following-login-required')
    if (activeAccount.busy) throw new FeatureApiError('account-busy')

    const followed = await this.options.douyu.readFollowedRooms(activeId, refresh, signal)
    if (signal.aborted) throw new FeatureApiError('cancelled')
    return adaptDouyuFollowedRooms(followed)
  }

  private async joinOrStartFlight(
    platform: Exclude<FollowingPlatform, 'douyu'>,
    cacheKey: string,
    revision: string,
    refresh: boolean,
    callerSignal: AbortSignal,
    callerRecord: ActiveCaller,
  ): Promise<RawFollowingReadResult> {
    let flight = this.sharedFlights.get(cacheKey)
    if (flight && (refresh || flight.revision !== revision)) {
      // Detach superseded flight so a fresh read starts cleanly without mutating newer cache.
      if (flight.revision !== revision) {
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
      const nextGen = (this.generations.get(cacheKey) ?? 0) + 1
      this.generations.set(cacheKey, nextGen)
      const controller = new AbortController()
      const flightSignal = AbortSignal.any([this.lifetime.signal, controller.signal])
      const created: SharedFlight = {
        key: cacheKey,
        revision,
        generation: nextGen,
        controller,
        waiters: new Set<symbol>(),
        promise: this.executePlatformRead(platform, flightSignal).then(result => {
          const currentGen = this.generations.get(cacheKey) ?? 0
          const stillValid = !this.disposed
            && !flightSignal.aborted
            && currentGen === nextGen
            && this.options.auth?.readRevision(platform) === revision
            && !this.options.auth?.loginInProgress(platform)
          if (stillValid) {
            this.cache.set(cacheKey, {
              revision,
              expiresAt: this.now() + CACHE_TTL_MS,
              generation: nextGen,
              value: result,
            })
          }
          return result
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
            reject(error)
          },
        )
      })
    } finally {
      releaseWaiter()
      callerRecord.releaseFlight = undefined
    }
  }

  private async executePlatformRead(
    platform: Exclude<FollowingPlatform, 'douyu'>,
    signal: AbortSignal,
  ): Promise<RawFollowingReadResult> {
    this.options.platformHost?.recordBuiltinCall(platform, 'following')
    const auth = this.options.auth!
    const common = {
      fetchImpl: this.options.fetchImpl,
      resolve: this.options.resolve,
      networkFor: this.options.networkFor,
      now: this.now,
      isBusy: () => auth.loginInProgress(platform),
      readRevision: () => auth.readRevision(platform),
    }

    if (platform === 'bilibili') {
      return readBilibiliFollowing({
        ...common,
        cookieHeader: url => auth.cookieHeader('bilibili', url),
      }, signal)
    }
    if (platform === 'huya') {
      return readHuyaFollowing({
        ...common,
        readCredentials: () => auth.readHuyaSendCredentials(),
      }, signal)
    }
    if (platform === 'twitch') {
      return readTwitchFollowing({
        ...common,
        twitchAuthorization: url => auth.twitchAuthorization(url),
      }, signal)
    }
    if (platform === 'douyin') {
      return readDouyinFollowing({
        ...common,
        cookieHeader: url => auth.cookieHeader('douyin', url),
      }, signal)
    }
    return readYoutubeFollowing({
      ...common,
      withReadOnlyCookies: (cb, sig) => auth.withYoutubeReadOnlyCookies(cb, sig),
    }, signal)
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
