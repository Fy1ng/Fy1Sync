import type { SavedRoom, SavedRoomMetadata } from '../../electron/featureContracts'
import type { RoomMetadataCollector } from '../../electron/savedRoomsMonitor'
import { SavedRoomImages } from '../../electron/savedRoomImages'
import { savedRoomTarget } from '../../src/core/savedRoomIdentity'
import { type ProxyConfig, hostAllowed } from '../config'
import { safeFetch } from '../safeFetch'
import { networkContext } from '../networkPolicy'
import type { PlatformKind } from './types'
import { FeatureApiError } from '../featureApiError'
import type { Resolver } from '../safeFetch'
import type { PlatformHostRouter } from '../../electron/plugins/platformHost'

type Metadata = Omit<SavedRoomMetadata, 'collectedAt' | 'startTimeSource'>
const AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/144.0.0.0 Safari/537.36'
const IMAGE_HOSTS: Record<string, string[]> = {
  douyu: ['apic.douyucdn.cn', '*.douyucdn.cn', '*.douyucdn2.cn'],
  bilibili: ['*.hdslb.com'],
  huya: ['*.huya.com', '*.msstatic.com'],
  douyin: ['*.douyinpic.com', '*.douyincdn.com', '*.byteimg.com', '*.bytecdn.cn'],
  twitch: ['static-cdn.jtvnw.net'],
  youtube: ['yt3.ggpht.com', 'yt3.googleusercontent.com', 'i.ytimg.com'],
}
const fail = (): never => { throw new Error('无法确认平台返回的直播间资料') }
const text = (value: unknown, max = 500): string => typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f-\x9f]/g, '').trim().slice(0, max) : ''

export function metadataTime(value: unknown, now: number): number | null {
  let time: number
  if (typeof value === 'string' && !/^\d+(?:\.\d+)?$/.test(value)) {
    // Locale timestamps without an offset use the platform's China time zone.
    const normalized = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(value) ? value.replace(' ', 'T') + '+08:00' : value
    if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(normalized)) return null
    time = Date.parse(normalized)
  } else {
    const numeric = typeof value === 'number' || typeof value === 'string' ? Number(value) : NaN
    time = numeric < 100_000_000_000 ? numeric * 1000 : numeric
  }
  return Number.isSafeInteger(time) && time >= 946_684_800_000 && time <= now ? time : null
}

function imageUrl(value: unknown, platform: string, extraHosts?: readonly string[]): string | null {
  const raw = text(value, 2048)
  if (!raw) return null
  const allowedHosts = extraHosts?.length
    ? [...new Set([...(IMAGE_HOSTS[platform] ?? []), ...extraHosts])]
    : (IMAGE_HOSTS[platform] ?? [])
  if (allowedHosts.length === 0) return null
  try {
    const url = new URL(raw.startsWith('//') ? `https:${raw}` : raw)
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port || !hostAllowed(url.hostname, allowedHosts)) return null
    url.protocol = 'https:'
    return url.href
  } catch { return null }
}

export function bilibiliAvatarWebpFallbackUrl(rawUrl: string): string | null {
  try {
    const url = new URL(rawUrl)
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash) return null
    if (!hostAllowed(url.hostname, ['*.hdslb.com'])) return null
    if (/%40/i.test(url.pathname) || !/^\/bfs\/[^@]+\.(?:jpe?g|png|webp|gif|avif)$/i.test(url.pathname)) return null
    url.pathname += '@.webp'
    return url.href
  } catch { return null }
}

export function createRoomMetadataCollector(options: {
  proxy: ProxyConfig
  userDataDir: string
  platformHost?: PlatformHostRouter
  fetchImpl?: typeof fetch
  resolve?: Resolver
  now?: () => number
}): RoomMetadataCollector {
  const images = new SavedRoomImages(options.userDataDir)
  return async (room: SavedRoom, signal: AbortSignal): Promise<SavedRoomMetadata> => {
    const platform = room.platform
    if (!options.proxy.enabled) return fail()
    const now = (options.now ?? Date.now)()
    const input = savedRoomTarget(room)
    const platformHost = options.platformHost
    if (!platformHost) {
      throw new FeatureApiError('plugin-required')
    }
    if (platformHost.whenCatalogPrepared) {
      const prep = await platformHost.whenCatalogPrepared(signal)
      if (signal.aborted || (!prep.ok && prep.reason === 'aborted')) {
        throw new Error('Metadata request cancelled')
      }
      if (!prep.ok) {
        const err = new Error(prep.message) as Error & { code?: string }
        err.code = 'plugin-host-unavailable'
        throw err
      }
    }
    const dynamicMediaHosts = platformHost.getMediaHosts(platform)
    const allowedHosts = [...new Set([...(IMAGE_HOSTS[platform] ?? []), ...dynamicMediaHosts])]

    const requestImage = async (url: string, init?: RequestInit): Promise<{ response: Response; finalUrl: string }> => {
      if (allowedHosts.length === 0) return fail()
      const result = await safeFetch(url, { ...options.proxy, hosts: allowedHosts, maxRedirects: 3, allowNonStandardPorts: false }, {
        signal, network: networkContext(platform as PlatformKind), method: init?.method,
        headers: { 'User-Agent': AGENT, ...Object.fromEntries(new Headers(init?.headers).entries()) },
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        ...(options.resolve ? { resolve: options.resolve } : {}),
      })
      if (!result.response.ok) { await result.response.body?.cancel(); return fail() }
      return { response: result.response, finalUrl: result.finalUrl.href }
    }

    const delegated = await platformHost.collectRoomMetadata(platform, {
      input,
      ...(room.metadata?.roomId ? { roomId: room.metadata.roomId } : {}),
      ...(room.metadata?.url ? { url: room.metadata.url } : {}),
    }, signal)
    if (!delegated.handled) throw new FeatureApiError('plugin-required')
    const m = delegated.metadata
    const cleanRoomId = text(m.roomId, 160)
    const cleanUrl = text(m.url, 500)
    if (!cleanRoomId || !cleanUrl || !/^https:\/\//.test(cleanUrl)) return fail()
    if (!['live', 'offline', 'replay', 'unknown'].includes(String(m.status))) return fail()
    const lastStartedAt = m.lastStartedAt === null || m.lastStartedAt === undefined ? null : metadataTime(m.lastStartedAt, now)
    const result: Metadata = {
      roomId: cleanRoomId,
      url: cleanUrl,
      nickname: text(m.nickname, 200),
      title: text(m.title, 500),
      avatarUrl: imageUrl(m.rawAvatarUrl, platform, dynamicMediaHosts),
      coverUrl: imageUrl(m.rawCoverUrl, platform, dynamicMediaHosts),
      status: m.status,
      lastStartedAt,
    }
    const pluginStartSource: SavedRoomMetadata['startTimeSource'] = lastStartedAt === null ? null : (m.startTimeSource ?? 'platform')

    // Avatar/cover failures preserve the previous local image while other metadata can refresh.
    let avatarUrl = room.metadata?.avatarUrl ?? null
    if (result.avatarUrl) {
      const fallback = platform === 'bilibili' ? bilibiliAvatarWebpFallbackUrl(result.avatarUrl) : null
      const candidates = fallback ? [result.avatarUrl, fallback] : [result.avatarUrl]
      for (const candidate of candidates) {
        if (signal.aborted) throw new Error('Metadata request cancelled')
        try {
          const cached = await images.cache(candidate, async url => (await requestImage(url, {
            headers: { Accept: 'image/webp,image/png,image/jpeg,image/gif,*/*;q=0.8' },
          })).response, signal)
          if (cached) { avatarUrl = cached; break }
        } catch {
          if (signal.aborted) throw new Error('Metadata request cancelled')
        }
        if (signal.aborted) throw new Error('Metadata request cancelled')
      }
    }
    let coverUrl = room.metadata?.coverUrl ?? null
    if (result.coverUrl) {
      try {
        const cached = await images.cache(result.coverUrl, async url => (await requestImage(url, {
          headers: { Accept: 'image/webp,image/png,image/jpeg,image/gif,*/*;q=0.8' },
        })).response, signal)
        if (cached) coverUrl = cached
      } catch {
        if (signal.aborted) throw new Error('Metadata request cancelled')
      }
    }
    if (signal.aborted) return fail()
    return {
      ...result,
      nickname: result.nickname || room.metadata?.nickname || '',
      title: result.title || room.metadata?.title || '',
      avatarUrl,
      coverUrl,
      collectedAt: (options.now ?? Date.now)(),
      startTimeSource: pluginStartSource,
    }
  }
}
