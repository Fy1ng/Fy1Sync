import { randomBytes } from 'node:crypto'
import { networkContext, type NetworkContext } from '../networkPolicy'
import type { Resolver } from '../safeFetch'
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
  type LiveSearchPlatformState,
  type LiveSearchResponse,
  type LiveSearchStatus,
} from './types'

const CACHE_TTL_MS = 45_000
const MAX_CACHE_ENTRIES = 64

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
  bilibiliCookieHeader?: (url: string) => Promise<string>
  fetchImpl?: typeof fetch
  resolve?: Resolver
  networkFor?: (platform: LiveSearchPlatform) => NetworkContext
  now?: () => number
  runner?: PlatformSearchRunner
  cacheTtlMs?: number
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
  private readonly inflight = new Map<string, Promise<LiveSearchItem[]>>()
  private readonly activeKeys = new Map<string, { latestGen: number; count: number }>()
  private nextGen = 0
  private readonly douyuDeviceId = randomBytes(16).toString('hex')
  private readonly now: () => number
  private readonly cacheTtlMs: number
  private readonly providerDeps: SearchProviderDeps

  constructor(private readonly options: LiveSearchServiceOptions = {}) {
    this.images = options.images ?? new SearchImageStore({
      fetchImpl: options.fetchImpl,
      resolve: options.resolve,
      networkFor: options.networkFor
        ? platform => (platform === 'douyin' ? networkContext('douyin') : options.networkFor!(platform))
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
  }

  async search(raw: unknown): Promise<LiveSearchResponse> {
    this.lifetime.signal.throwIfAborted()
    const request = parseLiveSearchRequest(raw)
    const targetPlatforms: readonly LiveSearchPlatform[] = request.platforms ?? SEARCH_PLATFORMS
    const normalizedQuery = normalizeCacheQuery(request.query)
    const startedAt = this.now()

    const outcomes = await Promise.all(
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
          const normalized = error instanceof SearchProviderError
            ? error
            : new SearchProviderError('unavailable', '搜索暂不可用，请稍后重试', error)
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

    const allItems = outcomes.flatMap(entry => entry.items)
    return {
      query: request.query,
      searchedAt: this.now(),
      items: sortLiveSearchItems(allItems, request.query),
      platforms: outcomes.map(entry => entry.state),
    }
  }

  dispose(): void {
    this.lifetime.abort()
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
    if (!refresh) {
      const shared = this.inflight.get(key)
      if (shared) return shared
    }
    const gen = ++this.nextGen
    const active = this.activeKeys.get(key)
    this.activeKeys.set(key, { latestGen: gen, count: (active?.count ?? 0) + 1 })
    const work = this.executePlatform(platform, query, this.lifetime.signal)
      .then(items => {
        if (!this.lifetime.signal.aborted && this.activeKeys.get(key)?.latestGen === gen) {
          this.writeCache(key, items)
        }
        return items
      })
      .finally(() => {
        if (this.inflight.get(key) === work) this.inflight.delete(key)
        const current = this.activeKeys.get(key)
        if (current) {
          if (current.count <= 1) this.activeKeys.delete(key)
          else this.activeKeys.set(key, { latestGen: current.latestGen, count: current.count - 1 })
        }
      })
    this.inflight.set(key, work)
    return work
  }

  private executePlatform(
    platform: LiveSearchPlatform,
    query: string,
    signal: AbortSignal,
  ): Promise<LiveSearchItem[]> {
    if (this.options.runner) {
      return this.options.runner(platform, query, signal)
    }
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
    }
  }
}
