import { expect, it, vi } from 'vitest'
import { FeatureApi } from '../server/featureApi'
import { DanmakuRelay } from '../server/danmaku/relay'
import { networkContext } from '../server/networkPolicy'
import type { ResolvedStream } from '../server/platforms/types'
import { registerPlatformRoomFeatures } from './platformRoomFeatures'

it('scopes room data and only opens the official links for the selected source', async () => {
  const api = new FeatureApi()
  const relay = new DanmakuRelay()
  const openExternal = vi.fn(async () => {})
  const readAccount = vi.fn(async () => null)
  const source: ResolvedStream = { platform: 'youtube', url: '/test-sources/official.mp4', kind: 'progressive',
    label: 'fixture', channel: 'abcdefghijk', requiresProxy: false }
  const features = registerPlatformRoomFeatures({
    api, relay, source: role => role === 'official' ? source : null, openExternal, network: networkContext,
    enabled: false, bilibiliAccount: readAccount, bilibiliCookieHeader: async () => '',
    proxy: { enabled: false, hosts: [], allowNonStandardPorts: false, maxRedirects: 0, requestTimeoutMs: 1000 },
  })
  const invoke = (method: string, args: unknown) => api.invoke(method, args, { senderId: 1 })
  try {
    features.select('bilibili:21452505')
    expect(await invoke('getBilibiliRoomInsights', { room: 'bilibili:21452505' })).toMatchObject({ ok: true, value: { room: 'bilibili:21452505' } })
    expect(await invoke('getBilibiliWatchEvidence', { room: 'bilibili:21452505' })).toMatchObject({ ok: false, code: 'not-available' })
    expect(readAccount).not.toHaveBeenCalled()
    expect(await invoke('openBilibiliRoomInfo', { room: 'bilibili:123' })).toMatchObject({ ok: false, code: 'room-changed' })
    expect(await invoke('readBilibiliLottery', { slot: 'official', watchId: 'watch-1', input: '21452505', reminders: false }))
      .toMatchObject({ ok: false, code: 'room-changed' })

    features.select('huya:660000')
    expect(await invoke('getBilibiliRoomInsights', { room: 'bilibili:21452505' })).toMatchObject({ ok: false, code: 'room-changed' })
    expect(await invoke('openHuyaOnTvRoom', { room: 'huya:660000' })).toMatchObject({ ok: true })
    expect(await invoke('openPlatformRoomInfo', { role: 'official', entry: 'drops' })).toMatchObject({ ok: false, code: 'room-changed' })
    expect(await invoke('openPlatformRoomInfo', { role: 'official', entry: 'history' })).toMatchObject({ ok: true })
    source.platform = 'twitch'
    source.channel = 'fixture_channel'
    expect(await invoke('openPlatformRoomInfo', { role: 'official', entry: 'channel' })).toMatchObject({ ok: true })
    expect(openExternal.mock.calls).toEqual([
      ['https://www.huya.com/660000'], ['https://myactivity.google.com/product/youtube'], ['https://www.twitch.tv/fixture_channel'],
    ])
    const events: Array<{ topic: string; data?: unknown }> = []
    const unsub = api.subscribe(event => events.push(event))
    features.sourceChanged('official')
    features.invalidateBilibili()
    unsub()
    expect(events).toEqual([
      { topic: 'bilibili-lottery-invalidated', data: { slot: 'official' } },
      { topic: 'bilibili-lottery-invalidated', data: {} },
    ])
  } finally { features.dispose(); relay.closeAll(); api.dispose() }
})

it('bounds delegated Bilibili lottery checkedAt clamping strictly to <= 5000ms positive clock skew (NB2)', async () => {
  vi.useFakeTimers()
  const now = 1_700_000_000_000
  vi.setSystemTime(now)
  const { createStubPlatformHost } = await import('./plugins/testPluginHost')
  const api = new FeatureApi()
  const relay = new DanmakuRelay()
  let nextCheckedAt: number = now
  const platformHost = createStubPlatformHost({
    bilibili: {
      id: 'bilibili',
      label: '哔哩哔哩',
      domains: ['live.bilibili.com'],
      capabilities: ['room-features'],
      roomFeatures: {
        async handle(kind) {
          expect(kind).toBe('bilibili-lottery-read')
          return {
            room: 'bilibili:21452505',
            status: 'ok',
            checkedAt: nextCheckedAt,
            lotteries: [],
          }
        },
      },
    },
  })
  const source: ResolvedStream = {
    platform: 'bilibili',
    url: '/test-sources/official.mp4',
    kind: 'progressive',
    label: 'fixture',
    channel: '21452505',
    sourceRoom: 'bilibili:21452505',
    requiresProxy: false,
  }
  const features = registerPlatformRoomFeatures({
    api,
    relay,
    source: role => role === 'official' ? source : null,
    openExternal: vi.fn(async () => {}),
    network: networkContext,
    enabled: true,
    bilibiliAccount: vi.fn(async () => null),
    bilibiliCookieHeader: async () => '',
    proxy: { enabled: false, hosts: [], allowNonStandardPorts: false, maxRedirects: 0, requestTimeoutMs: 1000 },
    platformHost,
  })
  const invoke = (args: unknown) => api.invoke('readBilibiliLottery', args, { senderId: 1 })
  try {
    // Boundary 1: now + 5000ms -> clamped to `now`.
    nextCheckedAt = now + 5_000
    const clamped = await invoke({ slot: 'official', watchId: 'w1', input: 'bilibili:21452505', reminders: false })
    expect(clamped).toMatchObject({ ok: true, value: { checkedAt: now } })

    // Boundary 2: now + 5001ms -> NOT clamped!
    nextCheckedAt = now + 5_001
    const beyondSkew = await invoke({ slot: 'official', watchId: 'w2', input: 'bilibili:21452505', reminders: false })
    expect(beyondSkew).toMatchObject({ ok: true, value: { checkedAt: now + 5_001 } })

    // Boundary 3: NaN -> NOT clamped!
    nextCheckedAt = Number.NaN
    const nanRes = await invoke({ slot: 'official', watchId: 'w3', input: 'bilibili:21452505', reminders: false })
    expect(nanRes.ok).toBe(true)
    if (nanRes.ok) expect(Number.isNaN((nanRes.value as { checkedAt: number }).checkedAt)).toBe(true)

    // Boundary 4: Infinity -> NOT clamped!
    nextCheckedAt = Number.POSITIVE_INFINITY
    const infRes = await invoke({ slot: 'official', watchId: 'w4', input: 'bilibili:21452505', reminders: false })
    expect(infRes).toMatchObject({ ok: true, value: { checkedAt: Number.POSITIVE_INFINITY } })
  } finally {
    features.dispose()
    platformHost.dispose()
    relay.closeAll()
    api.dispose()
    vi.useRealTimers()
  }
})

it('bounds delegated Douyin lottery observedAt clamping strictly to <= 5000ms positive clock skew', async () => {
  vi.useFakeTimers()
  const now = 1_700_000_000_000
  vi.setSystemTime(now)
  const { createStubPlatformHost } = await import('./plugins/testPluginHost')
  const api = new FeatureApi()
  const relay = new DanmakuRelay()
  vi.spyOn(relay, 'queryRoomClient').mockResolvedValue({ roomId: '7777777777777777777' })
  let nextObservedAt: number = now
  const platformHost = createStubPlatformHost({
    douyin: {
      id: 'douyin',
      label: '抖音',
      domains: ['live.douyin.com'],
      capabilities: ['room-features'],
      roomFeatures: {
        async handle(kind) {
          expect(kind).toBe('getDouyinLottery')
          return {
            room: 'douyin:100',
            roomId: '7777777777777777777',
            status: 'active',
            observedAt: nextObservedAt,
            activity: {
              id: '9000000000000000042',
              prize: { kind: 'virtual-currency', name: '测试福袋', description: '', count: 10, winners: 2 },
              conditions: [{ type: 1, label: '发弹幕' }],
              commentCommand: '口令',
              webSupport: 'unknown',
              platformTime: 1_700_000_000,
              drawTime: 1_700_000_060,
            },
          }
        },
      },
    },
  })
  const openExternal = vi.fn(async () => {})
  const features = registerPlatformRoomFeatures({
    api,
    relay,
    source: () => null,
    openExternal,
    network: networkContext,
    enabled: true,
    bilibiliAccount: vi.fn(async () => null),
    bilibiliCookieHeader: async () => '',
    proxy: { enabled: false, hosts: [], allowNonStandardPorts: false, maxRedirects: 0, requestTimeoutMs: 1000 },
    platformHost,
  })
  const invoke = (method: string, args: unknown) => api.invoke(method, args, { senderId: 1 })
  try {
    features.select('douyin:100')

    // Boundary 1: now + 5000ms -> clamped to `now`, so openDouyinLotteryRoom succeeds.
    nextObservedAt = now + 5_000
    const clamped = await invoke('getDouyinLottery', { room: 'douyin:100' })
    expect(clamped).toMatchObject({ ok: true, value: { observedAt: now } })
    expect(await invoke('openDouyinLotteryRoom', {
      room: 'douyin:100',
      roomId: '7777777777777777777',
      activityId: '9000000000000000042',
    })).toEqual({ ok: true, value: { opened: true } })
    expect(openExternal).toHaveBeenCalledTimes(1)

    // Boundary 2: now + 5001ms -> NOT clamped, so openDouyinLotteryRoom rejects with not-available.
    nextObservedAt = now + 5_001
    const beyondSkew = await invoke('getDouyinLottery', { room: 'douyin:100' })
    expect(beyondSkew).toMatchObject({ ok: true, value: { observedAt: now + 5_001 } })
    expect(await invoke('openDouyinLotteryRoom', {
      room: 'douyin:100',
      roomId: '7777777777777777777',
      activityId: '9000000000000000042',
    })).toMatchObject({ ok: false, code: 'not-available' })
    expect(openExternal).toHaveBeenCalledTimes(1)
  } finally {
    features.dispose()
    platformHost.dispose()
    relay.closeAll()
    api.dispose()
    vi.useRealTimers()
  }
})
