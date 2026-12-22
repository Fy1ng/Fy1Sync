/**
 * Self-contained Bilibili WBI signing (`node:crypto` MD5), `buvid3`/`wbiKey` session cache,
 * and room-identity lookup via `ctx.net.request`.
 */

import { createHash } from 'node:crypto'
import type { PluginBackendContext } from '../../../../packages/plugin-sdk'
import {
  asRecord,
  BILIBILI_REFERER,
  BILIBILI_USER_AGENT,
  bilibiliCount,
  bilibiliId,
  bilibiliRoomNumber,
  makeCodedError,
  parseJsonPreservingUnsafeIntegers,
} from './shared'

export const BILIBILI_WBI_MIXIN = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
  27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
  37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
  22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
] as const

const BUVID_TTL_MS = 30 * 60_000
const WBI_TTL_MS = 20 * 60_000
const SPI_URL = 'https://api.bilibili.com/x/frontend/finger/spi'
const NAV_URL = 'https://api.bilibili.com/x/web-interface/nav'
const ROOM_INIT_URL = 'https://api.live.bilibili.com/room/v1/Room/room_init'

export interface BilibiliRoomIdentity {
  readonly room: string
  readonly shortId?: string
  readonly anchorUid?: string
  readonly live: boolean
  readonly liveStartedAt?: number
}

export function extractWbiKey(navData: Record<string, unknown>): string | undefined {
  const wbi = asRecord(navData.wbi_img)
  const seed = [wbi.img_url, wbi.sub_url]
    .map(url => (typeof url === 'string' ? url.split('/').pop()?.split('.')[0] ?? '' : ''))
    .join('')
  if (!/^[0-9a-f]{64}$/i.test(seed)) return undefined
  return BILIBILI_WBI_MIXIN.map(index => seed[index]).join('').slice(0, 32)
}

export function signBilibili(params: Record<string, string>, key: string): string {
  const query = Object.keys(params)
    .sort()
    .map(name => `${encodeURIComponent(name)}=${encodeURIComponent(params[name]!.replace(/[!'()*]/g, ''))}`)
    .join('&')
  const wRid = createHash('md5').update(query + key).digest('hex')
  return `${query}&w_rid=${wRid}`
}

export async function fetchBilibiliApiData(
  ctx: Pick<PluginBackendContext, 'net'>,
  url: string,
  options: {
    signal?: AbortSignal
    cookie?: string
    referer?: string
    allowAnonymousNav?: boolean
    timeoutMs?: number
    authPlatform?: string
    authEpoch?: string | number
  } = {},
): Promise<Record<string, unknown>> {
  const target = new URL(url)
  const allowedHosts = ['api.live.bilibili.com', 'api.bilibili.com']
  if (
    target.protocol !== 'https:'
    || !allowedHosts.includes(target.hostname)
    || target.username
    || target.password
    || target.port
    || target.hash
  ) {
    throw makeCodedError('unavailable', '哔哩哔哩接口地址无效')
  }

  const headers: Record<string, string> = {
    Referer: options.referer ?? BILIBILI_REFERER,
    'User-Agent': BILIBILI_USER_AGENT,
    ...(options.cookie ? { Cookie: options.cookie } : {}),
  }

  const response = await ctx.net.request(
    {
      url: target.href,
      method: 'GET',
      platform: 'bilibili',
      headers,
      timeoutMs: options.timeoutMs ?? 15_000,
      redirect: 'manual',
      ...(options.authPlatform ? { authPlatform: options.authPlatform } : {}),
      ...(options.authEpoch !== undefined ? { authEpoch: options.authEpoch } : {}),
    },
    options.signal,
  )

  let parsed: Record<string, unknown>
  try {
    parsed = asRecord(parseJsonPreservingUnsafeIntegers(response.bodyText))
  } catch {
    throw makeCodedError('unavailable', '哔哩哔哩接口返回格式无效')
  }

  if (response.ok && (parsed.code === 0 || (options.allowAnonymousNav && parsed.code === -101))) {
    return asRecord(parsed.data)
  }
  if (parsed.code === -101) {
    throw makeCodedError('login-required', '请先登录哔哩哔哩')
  }
  throw makeCodedError('unavailable', '哔哩哔哩接口暂不可用')
}

export async function readBilibiliRoomIdentity(
  ctx: Pick<PluginBackendContext, 'net'>,
  room: string,
  signal?: AbortSignal,
): Promise<BilibiliRoomIdentity> {
  if (!bilibiliRoomNumber(room)) {
    throw makeCodedError('room-not-found', '哔哩哔哩房间号无效')
  }
  const data = await fetchBilibiliApiData(ctx, `${ROOM_INIT_URL}?id=${room}`, { signal })
  const canonical = bilibiliRoomNumber(data.room_id)
  const shortId = bilibiliRoomNumber(data.short_id)
  if (
    !canonical
    || (canonical !== room && shortId !== room)
    || bilibiliCount(data.live_status, 2) === undefined
  ) {
    throw makeCodedError('unavailable', '哔哩哔哩未返回可核对的房间')
  }
  const live = data.live_status === 1
  const start = bilibiliCount(data.live_time, 9_999_999_999)
  return {
    room: canonical,
    ...(shortId && shortId !== canonical ? { shortId } : {}),
    anchorUid: bilibiliId(data.uid),
    live,
    liveStartedAt: live && start ? start * 1000 : undefined,
  }
}

export interface BilibiliWbiContext {
  readonly cookie: string
  readonly buvid3: string
  readonly wbiKey: string
  readonly isLogin?: boolean
  readonly mid?: string
}

export class BilibiliWbiSession {
  private buvidCache: { buvid3: string; cookie: string; at: number } | null = null
  private wbiCache: { key: string; at: number } | null = null
  private readonly now: () => number

  constructor(now: () => number = Date.now) {
    this.now = now
  }

  async ensureBuvid(
    ctx: Pick<PluginBackendContext, 'net'>,
    existingCookie: string,
    signal?: AbortSignal,
    referer = 'https://www.bilibili.com/',
  ): Promise<{ buvid3: string; cookie: string }> {
    const existingBuvid3 = /(?:^|;\s*)buvid3=([^;]+)/.exec(existingCookie)?.[1]?.trim()
    if (existingBuvid3 && /^[a-zA-Z0-9-]{1,128}$/.test(existingBuvid3)) {
      return { buvid3: existingBuvid3, cookie: existingCookie }
    }
    const now = this.now()
    if (!this.buvidCache || now - this.buvidCache.at > BUVID_TTL_MS) {
      const spiData = await fetchBilibiliApiData(ctx, SPI_URL, { signal, referer, timeoutMs: 8_000 })
      const b3 = typeof spiData.b_3 === 'string' && /^[a-zA-Z0-9-]{1,128}$/.test(spiData.b_3) ? spiData.b_3 : ''
      const b4 = typeof spiData.b_4 === 'string' && /^[a-zA-Z0-9_=+/.%-]{1,256}$/.test(spiData.b_4) ? spiData.b_4 : ''
      if (!b3) {
        throw makeCodedError('unavailable', '无法获取哔哩哔哩访客标识')
      }
      this.buvidCache = {
        buvid3: b3,
        cookie: b4 ? `buvid3=${b3}; buvid4=${b4}` : `buvid3=${b3}`,
        at: now,
      }
    }
    const combined = existingCookie
      ? `${existingCookie}; ${this.buvidCache.cookie}`
      : this.buvidCache.cookie
    return { buvid3: this.buvidCache.buvid3, cookie: combined }
  }

  async getWbiContext(
    ctx: Pick<PluginBackendContext, 'net' | 'auth'>,
    options: {
      signal?: AbortSignal
      forceRefreshWbi?: boolean
      targetUrl?: string
      referer?: string
      includeAuth?: boolean
      requireFreshNav?: boolean
    } = {},
  ): Promise<BilibiliWbiContext> {
    const now = this.now()
    const targetUrl = options.targetUrl ?? 'https://api.bilibili.com/x/web-interface/wbi/search/type'
    const referer = options.referer ?? 'https://www.bilibili.com/'
    let baseCookie = ''
    if (options.includeAuth !== false && ctx.auth) {
      try {
        baseCookie = (await ctx.auth.getCookieHeader('bilibili', targetUrl))?.trim() ?? ''
      } catch {
        baseCookie = ''
      }
    }

    const { buvid3, cookie } = await this.ensureBuvid(ctx, baseCookie, options.signal, referer)

    let isLogin: boolean | undefined
    let mid: string | undefined
    if (
      options.requireFreshNav
      || options.forceRefreshWbi
      || !this.wbiCache
      || now - this.wbiCache.at > WBI_TTL_MS
    ) {
      const navData = await fetchBilibiliApiData(ctx, NAV_URL, {
        signal: options.signal,
        cookie,
        referer,
        allowAnonymousNav: true,
        timeoutMs: 8_000,
      })
      const key = extractWbiKey(navData)
      if (!key) {
        throw makeCodedError('unavailable', '无法获取哔哩哔哩签名密钥')
      }
      this.wbiCache = { key, at: now }
      isLogin = navData.isLogin === true
      mid = bilibiliId(navData.mid)
    }

    return {
      cookie,
      buvid3,
      wbiKey: this.wbiCache.key,
      ...(isLogin !== undefined ? { isLogin } : {}),
      ...(mid ? { mid } : {}),
    }
  }

  invalidateWbi(): void {
    this.wbiCache = null
  }

  invalidateAll(): void {
    this.buvidCache = null
    this.wbiCache = null
  }
}
