import { randomBytes } from 'node:crypto'
import { types as utilTypes } from 'node:util'
import { ERROR_TEXT, FeatureApiError } from '../featureApiError'
import { networkContext, type NetworkContext } from '../networkPolicy'
import type { Resolver } from '../safeFetch'
import type { PlatformHostRouter } from '../../electron/plugins/platformHost'
import { SearchImageStore } from './imageStore'
import {
  BilibiliSearchSession,
  SearchProviderError,
  searchBilibili,
  searchDouyu,
  searchHuya,
  searchTwitch,
  searchYouTube,
  type SearchProviderDeps,
} from './providers'
import { parseLiveSearchRequest } from './request'
import {
  SEARCH_PLATFORMS,
  type LiveSearchItem,
  type LiveSearchPlatform,
  type LiveSearchPlatformErrorCode,
  type LiveSearchPlatformState,
  type LiveSearchResponse,
  type LiveSearchStatus,
} from './types'

const CACHE_TTL_MS = 45_000
const MAX_CACHE_ENTRIES = 64
const VALID_SEARCH_ERROR_CODES = new Set<LiveSearchPlatformErrorCode>([
  'proxy-required',
  'rate-limited',
  'timeout',
  'unavailable',
  'plugin-required',
])

function normalizeSearchProviderError(error: unknown): SearchProviderError {
  if (error instanceof SearchProviderError) return error
  const rawCode = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined
  if (typeof rawCode === 'string' && VALID_SEARCH_ERROR_CODES.has(rawCode as LiveSearchPlatformErrorCode)) {
    const message = error instanceof Error && error.message.trim()
      ? error.message.trim()
      : '搜索暂不可用，请稍后重试'
    return new SearchProviderError(rawCode as LiveSearchPlatformErrorCode, message, error)
  }
  return new SearchProviderError('unavailable', '搜索暂不可用，请稍后重试', error)
}

type CacheEntry = {
  items: LiveSearchItem[]
  rawImages: ReadonlyArray<{ platform: LiveSearchPlatform; cover: string | null; avatar: string | null }>
  at: number
}

export type PlatformSearchRunner = (
  platform: LiveSearchPlatform,
  query: string,
  signal: AbortSignal,
) => Promise<LiveSearchItem[]>

export interface LiveSearchServiceOptions {
  images?: SearchImageStore
  platformHost?: PlatformHostRouter
  builtinPlatformsEnabled?: boolean
  bilibiliCookieHeader?: (url: string) => Promise<string>
  fetchImpl?: typeof fetch
  resolve?: Resolver
  networkFor?: (platform: LiveSearchPlatform) => NetworkContext
  now?: () => number
  runner?: PlatformSearchRunner
  cacheTtlMs?: number
}

const MAX_QUERY_LENGTH = 100
const INVALID_CONTROL_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/

function parseRequestWithAllowedPlatforms(raw: unknown, allowedPlatforms: readonly string[]): { query: string; platforms?: LiveSearchPlatform[]; refresh?: boolean } {
  if (!raw || typeof raw !== 'object' || utilTypes.isProxy(raw) || Array.isArray(raw)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(raw) as object | null)) {
    throw new FeatureApiError('invalid-arguments')
  }
  const allowedKeys = new Set(['query', 'platforms', 'refresh'])
  for (const key of Reflect.ownKeys(raw)) {
    if (typeof key !== 'string' || !allowedKeys.has(key)) {
      throw new FeatureApiError('invalid-arguments')
    }
    const descriptor = Object.getOwnPropertyDescriptor(raw, key)
    if (!descriptor || !('value' in descriptor)) {
      throw new FeatureApiError('invalid-arguments')
    }
  }
  const rec = raw as Record<string, unknown>
  if (typeof rec.query !== 'string' || INVALID_CONTROL_RE.test(rec.query)) {
    throw new FeatureApiError('invalid-arguments')
  }
  const query = rec.query.trim()
  if (!query || query.length > MAX_QUERY_LENGTH) {
    throw new FeatureApiError('invalid-arguments')
  }
  const allowedSet = new Set<string>([...SEARCH_PLATFORMS, ...allowedPlatforms])
  let platforms: LiveSearchPlatform[] | undefined
  if (rec.platforms !== undefined) {
    if (!Array.isArray(rec.platforms) || rec.platforms.length === 0 || rec.platforms.length > Math.max(SEARCH_PLATFORMS.length, allowedSet.size)) {
      throw new FeatureApiError('invalid-arguments')
    }
    const seen = new Set<string>()
    platforms = []
    for (const entry of rec.platforms) {
      if (typeof entry !== 'string' || !allowedSet.has(entry) || seen.has(entry)) {
        throw new FeatureApiError('invalid-arguments')
      }
      seen.add(entry)
      platforms.push(entry)
    }
  }
  if (rec.refresh !== undefined && typeof rec.refresh !== 'boolean') {
    throw new FeatureApiError('invalid-arguments')
  }
  return {
    query,
    ...(platforms ? { platforms } : {}),
    ...(rec.refresh === true ? { refresh: true } : {}),
  }
}

const STATUS_WEIGHT: Record<LiveSearchStatus, number> = {
  live: 0,
  replay: 1,
  offline: 2,
}

function normalizeCacheQuery(query: string): string {
  return query.trim().toLowerCase().replace(/\s+/g, ' ')
}

function matchTier(item: LiveSearchItem, normalizedQuery: string): number {
  const nick = item.nickname.toLowerCase()
  const roomId = item.roomId.toLowerCase()
  const displayRoom = (item.displayRoom ?? '').toLowerCase().replace(/^@/, '')
  const plainQuery = normalizedQuery.replace(/^@/, '')
  if (nick === normalizedQuery || roomId === plainQuery || (displayRoom && displayRoom === plainQuery)) {
    return 0
  }
  return 1
}

export function sortLiveSearchItems(items: readonly LiveSearchItem[], query: string): LiveSearchItem[] {
  const normalized = normalizeCacheQuery(query)
  return [...items].sort((a, b) => {
    const statusDiff = STATUS_WEIGHT[a.status] - STATUS_WEIGHT[b.status]
    if (statusDiff !== 0) return statusDiff
    const tierDiff = matchTier(a, normalized) - matchTier(b, normalized)
    if (tierDiff !== 0) return tierDiff
    if (a.relevanceRank !== b.relevanceRank) return a.relevanceRank - b.relevanceRank
    const viewersA = a.viewerCount ?? -1
    const viewersB = b.viewerCount ?? -1
    if (viewersA !== viewersB) return viewersB - viewersA
    return a.id.localeCompare(b.id)
  })
}

export class LiveSearchService {
  readonly images: SearchImageStore
  private readonly lifetime = new AbortController()
  private readonly bilibiliSession = new BilibiliSearchSession()
  private readonly cache = new Map<string, CacheEntry>()
  private readonly inflight = new Map<string, { epoch: number; promise: Promise<LiveSearchItem[]> }>()
  private readonly activeKeys = new Map<string, { latestGen: number; count: number }>()
  private readonly platformEpochs = new Map<string, number>()
  private readonly flightControllers = new Map<string, Set<AbortController>>()
  private nextGen = 0
  private readonly douyuDeviceId = randomBytes(16).toString('hex')
  private readonly now: () => number
  private readonly cacheTtlMs: number
  private readonly providerDeps: SearchProviderDeps
  private readonly releaseOwnerWatcher?: () => void

  constructor(private readonly options: LiveSearchServiceOptions = {}) {
    this.images = options.images ?? new SearchImageStore({
      fetchImpl: options.fetchImpl,
      resolve: options.resolve,
      networkFor: options.networkFor
        ? platform => (platform === 'douyin' ? networkContext('douyin') : options.networkFor!(platform))
        : undefined,
      platformPolicy: options.platformHost
        ? platform => {
            const mediaHosts = options.platformHost!.getMediaHosts(platform)
            const referer = options.platformHost!.getReferer(platform)
            return mediaHosts.length > 0 ? { mediaHosts, ...(referer ? { referer } : {}) } : null
          }
        : undefined,
    })
    this.now = options.now ?? Date.now
    this.cacheTtlMs = options.cacheTtlMs ?? CACHE_TTL_MS
    this.providerDeps = {
      images: this.images,
      bilibiliCookieHeader: options.bilibiliCookieHeader,
      fetchImpl: options.fetchImpl,
      resolve: options.resolve,
      networkFor: options.networkFor,
      now: this.now,
      douyuDeviceId: this.douyuDeviceId,
    }
    if (options.platformHost) {
      const syncPolicy = (platformId: string) => {
        const mediaHosts = options.platformHost!.getMediaHosts(platformId)
        const referer = options.platformHost!.getReferer(platformId)
        this.images.setPlatformMediaPolicy(
          platformId,
          mediaHosts.length > 0 ? { mediaHosts, ...(referer ? { referer } : {}) } : null,
        )
      }
      for (const entry of options.platformHost.getPlatformCatalog()) {
        if (entry.source === 'plugin') syncPolicy(entry.id)
      }
      this.releaseOwnerWatcher = options.platformHost.onPlatformOwnerChanged(({ platformId, reason }) => {
        syncPolicy(platformId)
        if (reason !== 'ready' && reason !== 'boot-activating') {
          this.invalidatePlatform(platformId)
        }
      })
    }
  }

  invalidatePlatform(platform?: LiveSearchPlatform): void {
    if (!platform) {
      for (const p of [...new Set([...this.platformEpochs.keys(), ...this.flightControllers.keys()])]) {
        this.platformEpochs.set(p, (this.platformEpochs.get(p) ?? 0) + 1)
      }
      this.cache.clear()
      this.inflight.clear()
      this.activeKeys.clear()
      for (const controllers of this.flightControllers.values()) {
        for (const controller of controllers) controller.abort()
      }
      this.flightControllers.clear()
      return
    }
    this.platformEpochs.set(platform, (this.platformEpochs.get(platform) ?? 0) + 1)
    const prefix = `${platform}\0`
    for (const key of [...this.cache.keys()]) {
      if (key.startsWith(prefix)) this.cache.delete(key)
    }
    for (const key of [...this.inflight.keys()]) {
      if (key.startsWith(prefix)) this.inflight.delete(key)
    }
    for (const key of [...this.activeKeys.keys()]) {
      if (key.startsWith(prefix)) this.activeKeys.delete(key)
    }
    const controllers = this.flightControllers.get(platform)
    if (controllers) {
      this.flightControllers.delete(platform)
      for (const controller of controllers) controller.abort()
    }
  }

  async search(raw: unknown): Promise<LiveSearchResponse> {
    this.lifetime.signal.throwIfAborted()
    if (this.options.platformHost?.whenCatalogPrepared) {
      const prep = await this.options.platformHost.whenCatalogPrepared(this.lifetime.signal)
      this.lifetime.signal.throwIfAborted()
      if (!prep.ok) {
        throw new FeatureApiError(prep.reason === 'aborted' ? 'cancelled' : 'plugin-host-unavailable')
      }
    }
    const builtinEnabled = this.options.builtinPlatformsEnabled ?? this.options.platformHost?.builtinPlatformsEnabled ?? false
    const availableSearchPlatforms = this.options.platformHost
      ? this.options.platformHost.listSearchPlatforms()
      : (builtinEnabled ? [...SEARCH_PLATFORMS] : [])
    const request = this.options.platformHost
      ? parseRequestWithAllowedPlatforms(raw, availableSearchPlatforms)
      : parseLiveSearchRequest(raw)
    const targetPlatforms: readonly LiveSearchPlatform[] = request.platforms ?? availableSearchPlatforms
    const normalizedQuery = normalizeCacheQuery(request.query)
    const startedAt = this.now()

    const epochsBefore = new Map<LiveSearchPlatform, number>(
      targetPlatforms.map(platform => [platform, this.platformEpochs.get(platform) ?? 0]),
    )

    const rawOutcomes = await Promise.all(
      targetPlatforms.map(async (platform): Promise<{ state: LiveSearchPlatformState; items: LiveSearchItem[] }> => {
        const key = `${platform}\0${normalizedQuery}`
        if (!request.refresh) {
          const cached = this.readCache(key, startedAt)
          if (cached) {
            return {
              state: { platform, ok: true, count: cached.length, fromCache: true },
              items: cached,
            }
          }
        }
        try {
          const items = await this.runPlatform(platform, request.query, key, request.refresh === true)
          return {
            state: { platform, ok: true, count: items.length },
            items,
          }
        } catch (error) {
          if (this.lifetime.signal.aborted) throw error
          const normalized = normalizeSearchProviderError(error)
          return {
            state: {
              platform,
              ok: false,
              count: 0,
              error: normalized.message,
              errorCode: normalized.errorCode,
            },
            items: [],
          }
        }
      }),
    )

    const outcomes = rawOutcomes.map(outcome => {
      const platform = outcome.state.platform
      if ((this.platformEpochs.get(platform) ?? 0) !== (epochsBefore.get(platform) ?? 0)) {
        return {
          state: {
            platform,
            ok: false,
            count: 0,
            error: '平台来源已切换，请重新搜索',
            errorCode: 'unavailable' as const,
          },
          items: [] as LiveSearchItem[],
        }
      }
      return outcome
    })

    const allItems = outcomes.flatMap(entry => entry.items)
    return {
      query: request.query,
      searchedAt: this.now(),
      items: sortLiveSearchItems(allItems, request.query),
      platforms: outcomes.map(entry => entry.state),
    }
  }

  dispose(): void {
    this.releaseOwnerWatcher?.()
    this.lifetime.abort()
    for (const controllers of this.flightControllers.values()) {
      for (const controller of controllers) controller.abort()
    }
    this.flightControllers.clear()
    this.cache.clear()
    this.inflight.clear()
    this.activeKeys.clear()
    this.bilibiliSession.clear()
    this.images.dispose()
  }

  private readCache(key: string, now: number): LiveSearchItem[] | null {
    const entry = this.cache.get(key)
    if (!entry) return null
    if (now - entry.at > this.cacheTtlMs) {
      this.cache.delete(key)
      return null
    }
    this.cache.delete(key)
    this.cache.set(key, entry)
    // Re-register raw URLs so cached search hits never reference evicted image tokens.
    for (const image of entry.rawImages) {
      if (image.cover) this.images.register(image.platform, image.cover)
      if (image.avatar) this.images.register(image.platform, image.avatar)
    }
    return entry.items
  }

  private writeCache(key: string, items: LiveSearchItem[]): void {
    if (this.cache.has(key)) this.cache.delete(key)
    else if (this.cache.size >= MAX_CACHE_ENTRIES) {
      const oldest = this.cache.keys().next().value
      if (oldest) this.cache.delete(oldest)
    }
    const rawImages = items.map(item => ({
      platform: item.platform,
      cover: this.images.resolveRegisteredUrl(item.coverUrl),
      avatar: this.images.resolveRegisteredUrl(item.avatarUrl),
    }))
    this.cache.set(key, { items, rawImages, at: this.now() })
  }

  private runPlatform(
    platform: LiveSearchPlatform,
    query: string,
    key: string,
    refresh: boolean,
  ): Promise<LiveSearchItem[]> {
    const ownerEpoch = this.platformEpochs.get(platform) ?? 0
    if (!refresh) {
      const shared = this.inflight.get(key)
      if (shared && shared.epoch === ownerEpoch) return shared.promise
    }
    const gen = ++this.nextGen
    const active = this.activeKeys.get(key)
    this.activeKeys.set(key, { latestGen: gen, count: (active?.count ?? 0) + 1 })
    const flightController = new AbortController()
    let controllers = this.flightControllers.get(platform)
    if (!controllers) {
      controllers = new Set()
      this.flightControllers.set(platform, controllers)
    }
    controllers.add(flightController)
    const signal = AbortSignal.any([this.lifetime.signal, flightController.signal])
    const work = this.executePlatform(platform, query, refresh, signal)
      .then(items => {
        const currentEpoch = this.platformEpochs.get(platform) ?? 0
        if (this.lifetime.signal.aborted || flightController.signal.aborted || currentEpoch !== ownerEpoch) {
          throw new SearchProviderError('unavailable', '平台来源已切换，请重新搜索')
        }
        if (this.activeKeys.get(key)?.latestGen === gen) {
          this.writeCache(key, items)
        }
        return items
      })
      .finally(() => {
        const set = this.flightControllers.get(platform)
        if (set) {
          set.delete(flightController)
          if (set.size === 0) this.flightControllers.delete(platform)
        }
        if (this.inflight.get(key)?.promise === work) this.inflight.delete(key)
        const current = this.activeKeys.get(key)
        if (current) {
          if (current.count <= 1) this.activeKeys.delete(key)
          else this.activeKeys.set(key, { latestGen: current.latestGen, count: current.count - 1 })
        }
      })
    this.inflight.set(key, { epoch: ownerEpoch, promise: work })
    return work
  }

  private async executePlatform(
    platform: LiveSearchPlatform,
    query: string,
    refresh: boolean,
    signal: AbortSignal,
  ): Promise<LiveSearchItem[]> {
    const platformHost = this.options.platformHost
    const builtinEnabled = this.options.builtinPlatformsEnabled ?? platformHost?.builtinPlatformsEnabled ?? false

    if (platformHost && (platformHost.isPluginOwned(platform) || !builtinEnabled)) {
      const delegated = await platformHost.search(platform, { query, refresh }, signal)
      if (delegated.handled) {
        return delegated.items.map((item, idx) => ({
          id: item.id,
          platform: item.platform,
          roomId: item.roomId,
          ...(item.displayRoom ? { displayRoom: item.displayRoom } : {}),
          url: item.url,
          nickname: item.nickname,
          title: item.title,
          ...(item.category ? { category: item.category } : {}),
          status: item.status,
          viewerCount: item.viewerCount,
          ...(item.viewerText ? { viewerText: item.viewerText } : {}),
          coverUrl: item.rawCoverUrl ? this.images.register(item.platform, item.rawCoverUrl) : null,
          avatarUrl: item.rawAvatarUrl ? this.images.register(item.platform, item.rawAvatarUrl) : null,
          relevanceRank: typeof item.relevanceRank === 'number' ? item.relevanceRank : idx,
        }))
      }
    }

    if (this.options.runner) {
      return this.options.runner(platform, query, signal)
    }
    if (!builtinEnabled) {
      throw new SearchProviderError('plugin-required', ERROR_TEXT['plugin-required'])
    }
    platformHost?.recordBuiltinCall(platform, 'search')
    switch (platform) {
      case 'douyu':
        return searchDouyu(query, this.providerDeps, signal)
      case 'huya':
        return searchHuya(query, this.providerDeps, signal)
      case 'bilibili':
        return searchBilibili(query, this.providerDeps, this.bilibiliSession, signal)
      case 'twitch':
        return searchTwitch(query, this.providerDeps, signal)
      case 'youtube':
        return searchYouTube(query, this.providerDeps, signal)
      default:
        throw new SearchProviderError('unavailable', '暂不支持该平台搜索')
    }
  }
}
