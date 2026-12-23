/**
 * Douyu room identity parser and bounded page resolver for `fy1.platform-douyu`.
 *
 * Resolves bare numeric IDs, `douyu:`/`dy:` prefixed room IDs, short/vanity URLs,
 * and `douyu.com` / `douyutv.com` room URLs to their authoritative numeric `roomInfo.rid`
 * via `ctx.net.request` ONLY (NEVER calls `ctx.douyu.resolveRoom`, preventing reentrant loops).
 */

import type {
  PluginNetRequest,
  PluginNetResponse,
  PluginRoomResolution,
  PluginStreamResolveFailure,
} from '../../../../packages/plugin-sdk'
import {
  asRecordOrNull,
  DOUYU_MOBILE_ORIGIN,
  DOUYU_ORIGIN,
  DOUYU_PLATFORM_ID,
  DOUYU_PLATFORM_LABEL,
  sanitizeDiagnosticDetail,
  sanitizeStreamerName,
  validDouyuRoom,
} from './constants'

const MAX_PAGE_BYTES = 1_048_576
const DEFAULT_TTL_MS = 60_000
const DEFAULT_CAPACITY = 128

const DOUYU_HOST_RE = /(?:^|\.)douyu(?:tv)?\.com$/i
const DOUYU_PREFIX_RE = /^(?:douyu|dy):(.*)$/i
const VANITY_SLUG_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/
const RESERVED_SLUGS = new Set([
  'directory',
  'search',
  'member',
  'cms',
  'lapi',
  'wgapi',
  'japi',
  'wjapi',
  'swf_api',
  'betard',
  'pages',
  'topic',
  'room',
  'beta',
  'client',
  'download',
  'favicon.ico',
  'robots.txt',
])

export interface DouyuRoomIdentity {
  readonly room: string
  readonly inputRoom: string
  readonly displayRoom?: string
  readonly streamerName?: string
}

export type DouyuRoomResult =
  | { readonly ok: true; readonly identity: DouyuRoomIdentity }
  | { readonly ok: false; readonly failure: PluginStreamResolveFailure }

export interface DouyuParsedTarget {
  readonly kind: 'numeric' | 'vanity'
  readonly target: string
}

export interface DouyuRoomResolverDeps {
  readonly net: {
    request(input: PluginNetRequest, signal?: AbortSignal): Promise<PluginNetResponse>
  }
  readonly now?: () => number
  readonly ttlMs?: number
  readonly capacity?: number
}

function fail(code: PluginStreamResolveFailure['code'], message: string, detail?: unknown): DouyuRoomResult {
  return {
    ok: false,
    failure: {
      code,
      message,
      hint: '请检查斗鱼房间号和网络后重试',
      ...(detail === undefined ? {} : { detail: sanitizeDiagnosticDetail(detail) }),
    },
  }
}

/** Parse numeric room IDs (bare, `douyu:`/`dy:` prefixed, or `douyu.com`/`douyutv.com` URL). */
export function parseDouyuRoom(input: string): string | null {
  const parsed = parseDouyuTarget(input)
  return parsed?.kind === 'numeric' ? parsed.target : null
}

/** Parse either a numeric room ID or a clean Douyu vanity URL slug. */
export function parseDouyuTarget(input: string): DouyuParsedTarget | null {
  const trimmed = input.trim()
  if (!trimmed) return null

  const prefixed = DOUYU_PREFIX_RE.exec(trimmed)
  if (prefixed) {
    const rest = prefixed[1]!.trim()
    const num = validDouyuRoom(rest)
    if (num) return { kind: 'numeric', target: num }
    if (VANITY_SLUG_RE.test(rest) && !RESERVED_SLUGS.has(rest.toLowerCase())) {
      return { kind: 'vanity', target: rest }
    }
    return null
  }

  const bare = validDouyuRoom(trimmed)
  if (bare) return { kind: 'numeric', target: bare }

  let url: URL
  try {
    url = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`)
  } catch {
    return null
  }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port) return null
  if (!DOUYU_HOST_RE.test(url.hostname)) return null

  const rid = url.searchParams.get('rid')
  if (rid !== null) {
    const validRid = validDouyuRoom(rid)
    return validRid ? { kind: 'numeric', target: validRid } : null
  }

  const segments = url.pathname.split('/').filter(Boolean)
  const numericSeg = [...segments].reverse().map(validDouyuRoom).find(Boolean)
  if (numericSeg) return { kind: 'numeric', target: numericSeg }

  // Support clean vanity URLs like `https://www.douyu.com/yjjpaopao` (single non-reserved slug).
  if (segments.length === 1) {
    const seg = segments[0]!
    const lower = seg.toLowerCase()
    if (VANITY_SLUG_RE.test(seg) && !RESERVED_SLUGS.has(lower) && !lower.startsWith('g_')) {
      return { kind: 'vanity', target: seg }
    }
  }
  return null
}

export function matchDouyuInput(input: string): {
  readonly matched: boolean
  readonly roomId?: string
  readonly canonicalUrl?: string
  readonly label?: string
} | null {
  const parsed = parseDouyuTarget(input)
  if (!parsed) return null
  return {
    matched: true,
    roomId: parsed.target,
    canonicalUrl: `${DOUYU_ORIGIN}/${parsed.target}`,
    label: DOUYU_PLATFORM_LABEL,
  }
}

/**
 * Parse `https://m.douyu.com/<target>` static `vike_pageContext` JSON.
 * Input route and `vipId` are aliases; only `roomInfo.rid` is authoritative.
 * Never executes scripts.
 */
export function parseDouyuRoomPage(page: string, inputRoom: string): DouyuRoomResult {
  if (Buffer.byteLength(page, 'utf8') > MAX_PAGE_BYTES) {
    return fail('upstream-error', '斗鱼直播间信息过大')
  }
  const scripts = [...page.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)].filter((match) => {
    const attributes = [...match[1]!.matchAll(/(?:^|\s)([\w:-]+)\s*=\s*(["'])(.*?)\2/g)]
    const value = (name: string) => {
      const found = attributes.filter(attribute => attribute[1]!.toLowerCase() === name)
      return found.length === 1 ? found[0]![3] : null
    }
    return value('id') === 'vike_pageContext' && value('type')?.toLowerCase() === 'application/json'
  })
  if (scripts.length !== 1) return fail('upstream-error', '暂时无法确认斗鱼直播间，请重试')

  try {
    const root = asRecordOrNull(
      JSON.parse(scripts[0]![2]!, (key: string, value: unknown, context?: { source?: string }) => {
        // Preserve raw non-canonical numeric tokens so unrelated nested components with `"rid": 0`
        // do not abort parsing, while authoritative `roomInfo.rid` enforces canonical positive integers.
        if (key === 'rid' && typeof value === 'number' && context?.source !== undefined) {
          return /^[1-9][0-9]{0,11}$/.test(context.source) ? value : context.source
        }
        return value
      }),
    )
    const room = asRecordOrNull(
      asRecordOrNull(asRecordOrNull(asRecordOrNull(root?.pageProps)?.room)?.roomInfo)?.roomInfo,
    )
    if (!room) return fail('upstream-error', '斗鱼直播间信息无效')
    if (Object.keys(room).length === 0) return fail('room-not-found', '斗鱼房间不存在')

    const id = validDouyuRoom(room.rid)
    if (!id) return fail('upstream-error', '斗鱼返回的直播间信息无效')

    const vipRoom = validDouyuRoom(room.vipId)
    const displayRoom = vipRoom ?? (inputRoom !== id ? (validDouyuRoom(inputRoom) ?? undefined) : undefined)
    const streamerName = sanitizeStreamerName(room.nickname ?? room.ownerName ?? room.owner_name)
    return {
      ok: true,
      identity: {
        room: id,
        inputRoom,
        ...(displayRoom ? { displayRoom } : {}),
        ...(streamerName ? { streamerName } : {}),
      },
    }
  } catch {
    return fail('upstream-error', '无法读取斗鱼直播间信息')
  }
}

export function toPluginRoomResolution(identity: DouyuRoomIdentity): PluginRoomResolution {
  return {
    roomId: identity.room,
    canonicalRoom: identity.room,
    ...(identity.displayRoom ? { displayRoom: identity.displayRoom } : {}),
    ...(identity.streamerName ? { streamerName: identity.streamerName } : {}),
    url: `${DOUYU_ORIGIN}/${identity.room}`,
  }
}

interface CachedIdentity {
  readonly room: string
  readonly displayRoom?: string
  readonly streamerName?: string
  readonly expires: number
}

interface PendingLookup {
  readonly controller: AbortController
  promise: Promise<DouyuRoomResult>
  subscribers: number
  settled: boolean
}

export class DouyuRoomResolver {
  private readonly cache = new Map<string, CachedIdentity>()
  private readonly pending = new Map<string, PendingLookup>()
  private readonly keyGenerations = new Map<string, number>()
  private lookupSeq = 0
  private readonly now: () => number
  private readonly ttlMs: number
  private readonly capacity: number

  constructor(private readonly deps: DouyuRoomResolverDeps) {
    this.now = deps.now ?? Date.now
    this.ttlMs = deps.ttlMs ?? DEFAULT_TTL_MS
    this.capacity = deps.capacity ?? DEFAULT_CAPACITY
  }

  getCachedIdentity(roomId: string): { readonly displayRoom?: string; readonly streamerName?: string } | undefined {
    const cached = this.cache.get(roomId)
    if (!cached || cached.expires <= this.now()) return undefined
    return {
      ...(cached.displayRoom ? { displayRoom: cached.displayRoom } : {}),
      ...(cached.streamerName ? { streamerName: cached.streamerName } : {}),
    }
  }

  clearCache(): void {
    this.cache.clear()
  }

  async resolve(
    input: string,
    signal?: AbortSignal,
    networkPurpose: 'api' | 'media' = 'api',
  ): Promise<DouyuRoomResult> {
    if (signal?.aborted) {
      return fail('upstream-error', '直播间查询已取消')
    }
    const parsed = parseDouyuTarget(input)
    if (!parsed) {
      return fail('unsupported-url', '无法识别斗鱼房间号')
    }

    const cacheKey = parsed.target.toLowerCase()
    const now = this.now()
    const cached = this.cache.get(cacheKey)
    if (cached && cached.expires > now) {
      return {
        ok: true,
        identity: {
          room: cached.room,
          inputRoom: parsed.target,
          ...(cached.displayRoom ? { displayRoom: cached.displayRoom } : {}),
          ...(cached.streamerName ? { streamerName: cached.streamerName } : {}),
        },
      }
    }
    this.cache.delete(cacheKey)

    if (networkPurpose === 'media') {
      // Do not coalesce uncached playback lookups across callers: each playback slot owns
      // its own parentCallId / network.signal across Worker IPC, so sharing Caller 1's
      // in-flight fetch would cancel Caller 2 when Caller 1 aborts.
      const gen = ++this.lookupSeq
      this.recordKeyGeneration(cacheKey, gen)
      return this.fetchAndParse(parsed, networkPurpose, signal, cacheKey, gen)
    }

    const pendingKey = `${networkPurpose}:${cacheKey}`
    let entry = this.pending.get(pendingKey)
    if (!entry) {
      if (this.pending.size >= this.capacity) {
        return fail('upstream-error', '直播间查询繁忙，请稍后重试')
      }
      const controller = new AbortController()
      const gen = ++this.lookupSeq
      this.recordKeyGeneration(cacheKey, gen)
      const created: PendingLookup = {
        controller,
        promise: Promise.resolve(fail('upstream-error', '直播间查询已取消')),
        subscribers: 0,
        settled: false,
      }
      created.promise = this.fetchAndParse(parsed, networkPurpose, controller.signal, cacheKey, gen).finally(() => {
        created.settled = true
        if (this.pending.get(pendingKey) === created) {
          this.pending.delete(pendingKey)
        }
      })
      this.pending.set(pendingKey, created)
      entry = created
    }

    const activeEntry = entry
    activeEntry.subscribers += 1
    let released = false
    const releaseSubscriber = () => {
      if (released) return
      released = true
      activeEntry.subscribers = Math.max(0, activeEntry.subscribers - 1)
      if (activeEntry.subscribers === 0 && !activeEntry.settled) {
        activeEntry.controller.abort()
        if (this.pending.get(pendingKey) === activeEntry) {
          this.pending.delete(pendingKey)
        }
      }
    }

    if (!signal) {
      try {
        return await activeEntry.promise
      } finally {
        releaseSubscriber()
      }
    }

    return new Promise<DouyuRoomResult>((resolve) => {
      const onAbort = () => {
        releaseSubscriber()
        resolve({
          ok: false,
          failure: { code: 'upstream-error', stage: 'resolve', reason: 'cancelled', message: '直播间查询已取消' },
        })
      }
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
      activeEntry.promise.then(
        (result) => {
          signal.removeEventListener('abort', onAbort)
          if (released) return
          releaseSubscriber()
          resolve(result)
        },
        (err) => {
          signal.removeEventListener('abort', onAbort)
          if (released) return
          releaseSubscriber()
          resolve(fail('upstream-error', '查询斗鱼直播间失败，请检查网络后重试', err))
        },
      )
    })
  }

  private async fetchAndParse(
    parsed: DouyuParsedTarget,
    networkPurpose: 'api' | 'media',
    signal: AbortSignal | undefined,
    cacheKey: string,
    gen: number,
  ): Promise<DouyuRoomResult> {
    try {
      const firstUrl = `${DOUYU_MOBILE_ORIGIN}/${encodeURIComponent(parsed.target)}`
      let res = await this.deps.net.request(
        {
          url: firstUrl,
          method: 'GET',
          platform: DOUYU_PLATFORM_ID,
          networkPurpose,
          redirect: 'manual',
          timeoutMs: 15_000,
          maxBytes: MAX_PAGE_BYTES,
          headers: {
            Accept: 'text/html',
            'User-Agent': 'Mozilla/5.0',
            Referer: `${DOUYU_MOBILE_ORIGIN}/`,
          },
        },
        signal,
      )

      // Allow at most one bounded redirect hop for vanity URLs that redirect to a canonical numeric room on douyu.com.
      if (parsed.kind === 'vanity' && res.status >= 300 && res.status < 400 && res.headers.location) {
        const redirected = resolveRedirectTarget(res.headers.location, firstUrl)
        if (!redirected) {
          return fail('room-not-found', '斗鱼房间不存在')
        }
        res = await this.deps.net.request(
          {
            url: `${DOUYU_MOBILE_ORIGIN}/${redirected}`,
            method: 'GET',
            platform: DOUYU_PLATFORM_ID,
            networkPurpose,
            redirect: 'manual',
            timeoutMs: 15_000,
            maxBytes: MAX_PAGE_BYTES,
            headers: {
              Accept: 'text/html',
              'User-Agent': 'Mozilla/5.0',
              Referer: `${DOUYU_MOBILE_ORIGIN}/`,
            },
          },
          signal,
        )
      }

      if (res.status === 404) {
        return fail('room-not-found', '斗鱼房间不存在')
      }
      if (!res.ok) {
        return {
          ok: false,
          failure: {
            code: 'upstream-error',
            status: res.status,
            stage: 'http',
            source: 'page',
            message: `查询斗鱼直播间失败 (HTTP ${res.status})`,
            hint: '请检查斗鱼房间号和网络后重试',
          },
        }
      }

      const result = parseDouyuRoomPage(res.bodyText, parsed.target)
      if (result.ok && !signal?.aborted && this.keyGenerations.get(cacheKey) === gen) {
        this.remember(cacheKey, result.identity)
        const roomKey = result.identity.room.toLowerCase()
        if (roomKey !== cacheKey) {
          const roomGen = this.keyGenerations.get(roomKey)
          if (roomGen === undefined || roomGen <= gen) {
            this.remember(roomKey, result.identity)
          }
        }
      }
      return result
    } catch (error) {
      if (signal?.aborted) {
        return {
          ok: false,
          failure: {
            code: 'upstream-error',
            stage: 'resolve',
            reason: 'cancelled',
            message: '直播间查询已取消',
          },
        }
      }
      return fail('upstream-error', '查询斗鱼直播间失败，请检查网络后重试', error)
    }
  }

  private recordKeyGeneration(key: string, gen: number): void {
    while (this.keyGenerations.size >= this.capacity * 4 && !this.keyGenerations.has(key)) {
      const oldest = this.keyGenerations.keys().next().value
      if (oldest === undefined) break
      this.keyGenerations.delete(oldest)
    }
    this.keyGenerations.set(key, gen)
  }

  private remember(key: string, identity: DouyuRoomIdentity): void {
    while (this.cache.size >= this.capacity) {
      const oldest = this.cache.keys().next().value
      if (oldest === undefined) break
      this.cache.delete(oldest)
    }
    this.cache.set(key, {
      room: identity.room,
      ...(identity.displayRoom ? { displayRoom: identity.displayRoom } : {}),
      ...(identity.streamerName ? { streamerName: identity.streamerName } : {}),
      expires: this.now() + this.ttlMs,
    })
  }
}

function resolveRedirectTarget(location: string, baseUrl: string): string | null {
  try {
    const resolved = new URL(location, baseUrl)
    if (resolved.protocol !== 'https:' && resolved.protocol !== 'http:') return null
    if (!DOUYU_HOST_RE.test(resolved.hostname)) return null
    const rid = resolved.searchParams.get('rid')
    if (rid) return validDouyuRoom(rid)
    return resolved.pathname.split('/').filter(Boolean).reverse().map(validDouyuRoom).find(Boolean) ?? null
  } catch {
    return null
  }
}
