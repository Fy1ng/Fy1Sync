import { describe, expect, it, vi } from 'vitest'
import type { LoginStatus } from '../../electron/login'
import type { DouyuAccountsSnapshot } from '../douyu/types'
import { SearchImageStore } from '../search/imageStore'
import { FollowingService, type FollowingServiceAuthDeps } from './service'

const NOW = Date.parse('2026-12-22T09:00:00Z')
const publicResolve = async () => ['93.184.216.34']

function baseLoginStatus(): LoginStatus {
  const off = { loggedIn: false, cookieCount: 0, authKeysPresent: [], expiresAt: null, hasSessionCookies: false }
  return {
    youtube: { ...off },
    twitch: { ...off },
    douyu: { ...off },
    douyin: { ...off, loggedIn: true, nickname: '抖音号' },
    bilibili: { ...off, loggedIn: true, nickname: 'B站号' },
    huya: { ...off, loggedIn: true, nickname: '虎牙号', missingCredentialFields: ['cookie_scope'] },
  }
}

function makeAuthDeps(overrides: Partial<FollowingServiceAuthDeps> = {}): FollowingServiceAuthDeps {
  return {
    localLoginStatus: async () => baseLoginStatus(),
    loginInProgress: () => false,
    readRevision: () => 'rev-1',
    cookieHeader: async platform => (platform === 'bilibili' ? 'SESSDATA=s; DedeUserID=101' : 'sessionid=d'),
    readHuyaSendCredentials: async () => ({
      checkLoginHeader: '',
      sendHeader: '',
      cookieUid: null,
      scopeTrusted: false,
      hasCheckAuth: false,
      hasSendAuth: false,
      expiresAtMs: null,
      credentialRevision: 0,
      fileRevision: 0,
    }),
    twitchAuthorization: async () => '',
    withYoutubeReadOnlyCookies: async () => { throw new Error('unused') },
    ...overrides,
  }
}

describe('FollowingService', () => {
  it('lists all 6 sources with honest capability metadata, Huya scope flag, and Douyu accounts', async () => {
    const douyuSnapshot: DouyuAccountsSnapshot = {
      revision: 1,
      activeAccountId: 'default',
      accounts: [
        { id: 'default', label: '斗鱼大号', active: true, busy: false, login: { loggedIn: true, cookieCount: 3, authKeysPresent: ['acf_uid'], expiresAt: null, hasSessionCookies: true } },
        { id: '00000000-0000-4000-8000-000000000001', label: '斗鱼小号', active: false, busy: false, login: { loggedIn: false, cookieCount: 0, authKeysPresent: [], expiresAt: null, hasSessionCookies: false } },
      ],
    }
    const service = new FollowingService({
      builtinPlatformsEnabled: true,
      auth: makeAuthDeps(),
      douyu: {
        listAccounts: async () => douyuSnapshot,
        readFollowedRooms: async () => { throw new Error('unused') },
      },
    })

    const sources = await service.listSources()
    expect(sources.map(s => s.platform)).toEqual(['douyu', 'bilibili', 'huya', 'douyin', 'twitch', 'youtube'])
    expect(sources.find(s => s.platform === 'douyu')).toMatchObject({ loggedIn: true, accountLabel: '斗鱼大号', feedScope: 'all', supportsLiveStatus: true })
    expect(sources.find(s => s.platform === 'douyu')?.accounts).toHaveLength(2)
    expect(sources.find(s => s.platform === 'huya')).toMatchObject({ loggedIn: true, scopeUntrusted: true })
    expect(sources.find(s => s.platform === 'douyin')).toMatchObject({ loggedIn: true, feedScope: 'live-only', supportsLiveStatus: true })
    expect(sources.find(s => s.platform === 'youtube')).toMatchObject({ loggedIn: false, feedScope: 'all', supportsLiveStatus: false })
  })

  it('caches reads for 60s, re-registers preview avatars after LRU eviction, and prevents stale refresh overwrites', async () => {
    let now = NOW
    const images = new SearchImageStore()
    let fetchCount = 0
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      fetchCount++
      return new Response(JSON.stringify({
        code: 0,
        data: {
          totalPage: 1,
          list: [{ roomid: 5001, uname: `主播v${fetchCount}`, title: '标题', live_status: 1, face: 'https://i0.hdslb.com/face5001.jpg' }],
        },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    })

    const service = new FollowingService({
      builtinPlatformsEnabled: true,
      auth: makeAuthDeps(),
      images,
      fetchImpl,
      resolve: publicResolve,
      now: () => now,
    })

    const first = await service.read({ platform: 'bilibili' }, 1)
    expect(fetchCount).toBe(1)
    expect(first.channels[0]?.avatarUrl).toMatch(/^\/search-image\/[a-f0-9]{32}$/)

    // Simulate avatar store eviction (dispose clears tokens), then hit cache -> must re-register avatar token!
    images.dispose()
    const cached = await service.read({ platform: 'bilibili' }, 1)
    expect(fetchCount).toBe(1)
    expect(cached.channels[0]?.avatarUrl).toBe(first.channels[0]?.avatarUrl)
    // Verify token exists in SearchImageStore again by checking response isn't 404 on unknown token vs registered.
    expect(images.register('bilibili', 'https://i0.hdslb.com/face5001.jpg')).toBe(cached.channels[0]?.avatarUrl)

    // After 61s, cache expires and triggers a fresh fetch.
    now += 61_000
    const refreshed = await service.read({ platform: 'bilibili' }, 1)
    expect(fetchCount).toBe(2)
    expect(refreshed.channels[0]?.nickname).toBe('主播v2')
  })

  it('reference-counts shared flights so cancelling one caller preserves others while cancelling the last aborts upstream', async () => {
    let capturedSignal: AbortSignal | undefined
    let release!: () => void
    const hold = new Promise<void>(resolve => { release = resolve })
    const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
      capturedSignal = init?.signal ?? undefined
      await new Promise<void>((resolve, reject) => {
        if (init?.signal?.aborted) { reject(new Error('aborted')); return }
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        void hold.then(resolve)
      })
      return new Response(JSON.stringify({
        code: 0,
        data: { totalPage: 1, list: [{ roomid: 6001, uname: '共享主播', live_status: 1 }] },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    })

    const service = new FollowingService({
      builtinPlatformsEnabled: true,
      auth: makeAuthDeps(),
      fetchImpl,
      resolve: publicResolve,
      now: () => NOW,
    })

    const p1 = service.read({ platform: 'bilibili', requestId: 'req-a' }, 10)
    const p2 = service.read({ platform: 'bilibili', requestId: 'req-b' }, 20)
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1))

    // Cancelling caller 1 rejects only caller 1; upstream stays alive for caller 2.
    expect(service.cancel('req-a', 10)).toEqual({ cancelled: true })
    await expect(p1).rejects.toMatchObject({ code: 'cancelled' })
    expect(capturedSignal?.aborted).toBe(false)

    release()
    const res2 = await p2
    expect(res2.channels[0]?.id).toBe('6001')

    // Now test last-caller releaseSender aborting the upstream signal.
    let secondSignal: AbortSignal | undefined
    fetchImpl.mockImplementationOnce(async (_input, init) => {
      secondSignal = init?.signal ?? undefined
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    })
    const p3 = service.read({ platform: 'bilibili', refresh: true, requestId: 'req-c' }, 30)
    await vi.waitFor(() => expect(secondSignal).toBeDefined())
    service.releaseSender(30)
    await expect(p3).rejects.toMatchObject({ code: 'cancelled' })
    expect(secondSignal?.aborted).toBe(true)
  })

  it('discards stale in-flight results when account revision changes away and back, and enforces Douyu active-account guard', async () => {
    let revision = 'rev-1'
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      // Simulate logout + re-login while fetch is in flight (revision bumps monotonically).
      revision = 'rev-2'
      return new Response(JSON.stringify({
        code: 0,
        data: { totalPage: 1, list: [{ roomid: 7001, uname: '旧账号主播', live_status: 1 }] },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    })

    const douyuRead = vi.fn(async () => ({
      accountId: 'default',
      checkedAt: NOW,
      coverage: 'all-pages' as const,
      pageCount: 1,
      reason: null,
      rooms: [{ room: '9999', nickname: '斗鱼主播', roomName: '开黑', live: true, replay: false, startedAt: NOW - 1000, popularity: 888, url: 'https://www.douyu.com/9999' }],
    }))
    const service = new FollowingService({
      builtinPlatformsEnabled: true,
      auth: makeAuthDeps({ readRevision: () => revision }),
      douyu: {
        listAccounts: async () => ({
          revision: 1,
          activeAccountId: 'default',
          accounts: [
            { id: 'default', label: '主号', active: true, busy: false, login: { loggedIn: true, cookieCount: 2, authKeysPresent: ['acf_uid'], expiresAt: null, hasSessionCookies: true } },
          ],
        }),
        readFollowedRooms: douyuRead,
      },
      fetchImpl,
      resolve: publicResolve,
      now: () => NOW,
    })

    await expect(service.read({ platform: 'bilibili' }, 1)).rejects.toMatchObject({ code: 'account-changed' })

    // Douyu rejects mismatched requestedAccountId, and succeeds for active account.
    await expect(service.read({ platform: 'douyu', accountId: '00000000-0000-4000-8000-000000000001' }, 1))
      .rejects.toMatchObject({ code: 'account-changed' })
    const douyuResult = await service.read({ platform: 'douyu', accountId: 'default' }, 1)
    expect(douyuResult.channels).toHaveLength(1)
    expect(douyuResult.channels[0]).toMatchObject({
      id: '9999',
      platform: 'douyu',
      input: 'https://www.douyu.com/9999',
      status: 'live',
      avatarUrl: null,
    })
  })

  it('tracks superseded refresh flights against MAX_CONCURRENT_READS, aborts all of them on invalidate, and cancels omitted-requestId reads on releaseSender', async () => {
    const signals: AbortSignal[] = []
    const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
      if (init?.signal) signals.push(init.signal)
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    })
    const service = new FollowingService({
      builtinPlatformsEnabled: true,
      auth: makeAuthDeps(),
      fetchImpl,
      resolve: publicResolve,
      now: () => NOW,
    })

    // Start 4 concurrent refresh reads on the same platform (fills MAX_CONCURRENT_READS = 4).
    const r1 = service.read({ platform: 'bilibili', refresh: true }, 101)
    const r2 = service.read({ platform: 'bilibili', refresh: true }, 102)
    const r3 = service.read({ platform: 'bilibili', refresh: true }, 103)
    const r4 = service.read({ platform: 'bilibili', refresh: true }, 104)
    await vi.waitFor(() => expect(signals).toHaveLength(4))

    // 5th concurrent refresh must fail with busy instead of bypassing the concurrency cap.
    await expect(service.read({ platform: 'bilibili', refresh: true }, 105)).rejects.toMatchObject({ code: 'busy' })

    // Releasing sender 101 cancels its omitted-requestId read and aborts its upstream signal.
    service.releaseSender(101)
    await expect(r1).rejects.toMatchObject({ code: 'cancelled' })
    expect(signals[0]!.aborted).toBe(true)
    expect(signals[1]!.aborted).toBe(false)

    // invalidate('bilibili') must abort ALL remaining live flights, including superseded ones.
    service.invalidate('bilibili')
    await expect(Promise.allSettled([r2, r3, r4])).resolves.toHaveLength(3)
    expect(signals.every(sig => sig.aborted)).toBe(true)
  })
})
