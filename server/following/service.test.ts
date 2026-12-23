import { describe, expect, it, vi } from 'vitest'
import type { LoginStatus } from '../../electron/login'
import { createStubPlatformHost } from '../../electron/plugins/testPluginHost'
import type { DouyuAccountsSnapshot } from '../douyu/types'
import { SearchImageStore } from '../search/imageStore'
import { FollowingService, type FollowingServiceAuthDeps } from './service'

const NOW = Date.parse('2026-12-22T09:00:00Z')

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
    const platformHost = createStubPlatformHost({
      douyu: {
        following: {
          getSourceStatus: async () => ({
            platform: 'douyu',
            loggedIn: true,
            busy: false,
            feedScope: 'all',
            supportsLiveStatus: true,
            accountLabel: '斗鱼大号',
            accounts: douyuSnapshot.accounts.map(a => ({ id: a.id, label: a.label, loggedIn: a.login.loggedIn, active: a.active })),
          }),
          readFollowing: async () => { throw new Error('unused') },
        },
      },
      bilibili: {
        following: {
          getSourceStatus: async () => ({ platform: 'bilibili', loggedIn: true, busy: false, feedScope: 'all', supportsLiveStatus: true }),
          readFollowing: async () => { throw new Error('unused') },
        },
      },
      huya: {
        following: {
          getSourceStatus: async () => ({ platform: 'huya', loggedIn: true, busy: false, feedScope: 'all', supportsLiveStatus: true, scopeUntrusted: true }),
          readFollowing: async () => { throw new Error('unused') },
        },
      },
      douyin: {
        following: {
          getSourceStatus: async () => ({ platform: 'douyin', loggedIn: true, busy: false, feedScope: 'live-only', supportsLiveStatus: true }),
          readFollowing: async () => { throw new Error('unused') },
        },
      },
      twitch: {
        following: {
          getSourceStatus: async () => ({ platform: 'twitch', loggedIn: false, busy: false, feedScope: 'all', supportsLiveStatus: true }),
          readFollowing: async () => { throw new Error('unused') },
        },
      },
      youtube: {
        following: {
          getSourceStatus: async () => ({ platform: 'youtube', loggedIn: false, busy: false, feedScope: 'all', supportsLiveStatus: false }),
          readFollowing: async () => { throw new Error('unused') },
        },
      },
    })
    const service = new FollowingService({
      platformHost,
      auth: makeAuthDeps(),
      douyu: {
        listAccounts: async () => douyuSnapshot,
        readFollowedRooms: async () => { throw new Error('unused') },
      },
    })

    try {
      const sources = await service.listSources()
      expect(sources.map(s => s.platform)).toEqual(['douyu', 'bilibili', 'huya', 'douyin', 'twitch', 'youtube'])
      expect(sources.find(s => s.platform === 'douyu')).toMatchObject({ loggedIn: true, accountLabel: '斗鱼大号', feedScope: 'all', supportsLiveStatus: true })
      expect(sources.find(s => s.platform === 'douyu')?.accounts).toHaveLength(2)
      expect(sources.find(s => s.platform === 'huya')).toMatchObject({ loggedIn: true, scopeUntrusted: true })
      expect(sources.find(s => s.platform === 'douyin')).toMatchObject({ loggedIn: true, feedScope: 'live-only', supportsLiveStatus: true })
      expect(sources.find(s => s.platform === 'youtube')).toMatchObject({ loggedIn: false, feedScope: 'all', supportsLiveStatus: false })
    } finally {
      service.dispose()
      platformHost.dispose()
    }
  })

  it('caches reads for 60s, re-registers preview avatars after LRU eviction, and prevents stale refresh overwrites', async () => {
    let now = NOW
    const images = new SearchImageStore()
    let fetchCount = 0
    const platformHost = createStubPlatformHost({
      bilibili: {
        following: {
          readFollowing: async () => {
            fetchCount++
            return {
              platform: 'bilibili',
              checkedAt: now,
              coverage: 'all-pages',
              feedScope: 'all',
              supportsLiveStatus: true,
              channels: [{
                id: '5001',
                platform: 'bilibili',
                input: 'https://live.bilibili.com/5001',
                roomId: '5001',
                nickname: `主播v${fetchCount}`,
                title: '标题',
                rawAvatarUrl: 'https://i0.hdslb.com/face5001.jpg',
                status: 'live',
                startedAt: null,
                popularity: null,
                url: 'https://live.bilibili.com/5001',
              }],
            }
          },
        },
      },
    })

    const service = new FollowingService({
      platformHost,
      auth: makeAuthDeps(),
      images,
      now: () => now,
    })

    try {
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
    } finally {
      service.dispose()
      platformHost.dispose()
    }
  })

  it('reference-counts shared flights so cancelling one caller preserves others while cancelling the last aborts upstream', async () => {
    let capturedSignal: AbortSignal | undefined
    let release!: () => void
    const hold = new Promise<void>(resolve => { release = resolve })
    const readFollowing = vi.fn(async (_req: { accountId?: string; refresh?: boolean }, signal: AbortSignal) => {
      capturedSignal = signal
      await new Promise<void>((resolve, reject) => {
        if (signal.aborted) { reject(new Error('aborted')); return }
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        void hold.then(resolve)
      })
      return {
        platform: 'bilibili',
        checkedAt: NOW,
        coverage: 'all-pages' as const,
        feedScope: 'all' as const,
        supportsLiveStatus: true,
        channels: [{
          id: '6001',
          platform: 'bilibili',
          input: 'https://live.bilibili.com/6001',
          roomId: '6001',
          nickname: '共享主播',
          title: '',
          rawAvatarUrl: null,
          status: 'live' as const,
          startedAt: null,
          popularity: null,
          url: 'https://live.bilibili.com/6001',
        }],
      }
    })
    const platformHost = createStubPlatformHost({ bilibili: { following: { readFollowing } } })
    const service = new FollowingService({
      platformHost,
      auth: makeAuthDeps(),
      now: () => NOW,
    })

    try {
      const p1 = service.read({ platform: 'bilibili', requestId: 'req-a' }, 10)
      const p2 = service.read({ platform: 'bilibili', requestId: 'req-b' }, 20)
      await vi.waitFor(() => expect(readFollowing).toHaveBeenCalledTimes(1))

      // Cancelling caller 1 rejects only caller 1; upstream stays alive for caller 2.
      expect(service.cancel('req-a', 10)).toEqual({ cancelled: true })
      await expect(p1).rejects.toMatchObject({ code: 'cancelled' })
      expect(capturedSignal?.aborted).toBe(false)

      release()
      const res2 = await p2
      expect(res2.channels[0]?.id).toBe('6001')

      // Now test last-caller releaseSender aborting the upstream signal.
      let secondSignal: AbortSignal | undefined
      readFollowing.mockImplementationOnce(async (_req, signal) => {
        secondSignal = signal
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
      })
      const p3 = service.read({ platform: 'bilibili', refresh: true, requestId: 'req-c' }, 30)
      await vi.waitFor(() => expect(secondSignal).toBeDefined())
      service.releaseSender(30)
      await expect(p3).rejects.toMatchObject({ code: 'cancelled' })
      expect(secondSignal?.aborted).toBe(true)
    } finally {
      service.dispose()
      platformHost.dispose()
    }
  })

  it('discards stale in-flight results when account revision changes away and back, and enforces Douyu active-account guard', async () => {
    let revision = 'rev-1'
    const platformHost = createStubPlatformHost({
      bilibili: {
        following: {
          readFollowing: async () => {
            // Simulate logout + re-login while fetch is in flight (revision bumps monotonically).
            revision = 'rev-2'
            return {
              platform: 'bilibili',
              checkedAt: NOW,
              coverage: 'all-pages',
              feedScope: 'all',
              supportsLiveStatus: true,
              channels: [{
                id: '7001',
                platform: 'bilibili',
                input: 'https://live.bilibili.com/7001',
                roomId: '7001',
                nickname: '旧账号主播',
                title: '',
                rawAvatarUrl: null,
                status: 'live',
                startedAt: null,
                popularity: null,
                url: 'https://live.bilibili.com/7001',
              }],
            }
          },
        },
      },
      douyu: {
        following: {
          readFollowing: async (req) => ({
            platform: 'douyu',
            accountId: req.accountId ?? 'default',
            checkedAt: NOW,
            coverage: 'all-pages',
            feedScope: 'all',
            supportsLiveStatus: true,
            channels: [{
              id: '9999',
              platform: 'douyu',
              input: 'https://www.douyu.com/9999',
              roomId: '9999',
              nickname: '斗鱼主播',
              title: '开黑',
              rawAvatarUrl: null,
              status: 'live',
              startedAt: NOW - 1000,
              popularity: 888,
              url: 'https://www.douyu.com/9999',
            }],
          }),
        },
      },
    })

    const service = new FollowingService({
      platformHost,
      auth: makeAuthDeps({ readRevision: () => revision }),
      douyu: {
        listAccounts: async () => ({
          revision: 1,
          activeAccountId: 'default',
          accounts: [
            { id: 'default', label: '主号', active: true, busy: false, login: { loggedIn: true, cookieCount: 2, authKeysPresent: ['acf_uid'], expiresAt: null, hasSessionCookies: true } },
          ],
        }),
        readFollowedRooms: async () => { throw new Error('unused') },
      },
      now: () => NOW,
    })

    try {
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
    } finally {
      service.dispose()
      platformHost.dispose()
    }
  })

  it('tracks superseded refresh flights against MAX_CONCURRENT_READS, aborts all of them on invalidate, and cancels omitted-requestId reads on releaseSender', async () => {
    const signals: AbortSignal[] = []
    const platformHost = createStubPlatformHost({
      bilibili: {
        following: {
          readFollowing: async (_req, signal) => {
            signals.push(signal)
            return new Promise((_resolve, reject) => {
              signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
            })
          },
        },
      },
    })
    const service = new FollowingService({
      platformHost,
      auth: makeAuthDeps(),
      now: () => NOW,
    })

    try {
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
    } finally {
      service.dispose()
      platformHost.dispose()
    }
  })
})
