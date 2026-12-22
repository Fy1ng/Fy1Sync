import { afterEach, describe, expect, it, vi } from 'vitest'
import { FeatureApi } from '../server/featureApi'
import { resolveConfig } from '../server/config'
import { DanmakuRelay } from '../server/danmaku/relay'
import type { ResolvedStream } from '../server/platforms/types'
import { BilibiliLotteryService, type BilibiliLotteryDeps } from './bilibiliLottery'
import { registerPlatformRoomFeatures } from './platformRoomFeatures'
import type { PlatformHostRouter } from './plugins/platformHost'
import { parseBilibiliLottery } from '../server/platforms/bilibiliLottery'
import { BILIBILI_LOTTERY_FIXTURE_NOW as NOW, bilibiliLotteryFixture } from '../server/platforms/fixtures/bilibiliLottery'

const services: BilibiliLotteryService[] = []
afterEach(() => { services.splice(0).forEach(service => service.dispose()); vi.useRealTimers(); vi.restoreAllMocks() })
function setup(read = vi.fn<BilibiliLotteryDeps['read']>(async () => parseBilibiliLottery(bilibiliLotteryFixture(), '21452505', NOW))) {
  const clock = { now: NOW }, notify = vi.fn(), openExternal = vi.fn(async () => {})
  const service = new BilibiliLotteryService({ read, notify, openExternal, now: () => clock.now })
  services.push(service)
  const context = { senderId: 1 }, args = { slot: 'commentary' as const, watchId: 'watch-1', input: '6', reminders: false }
  const watch = { slot: args.slot, watchId: args.watchId }
  const open = { ...watch, room: '21452505', activityId: '771' }
  return { service, args, watch, open, context, read, notify, openExternal, clock }
}

describe('Bilibili lottery service lifecycle', () => {
  it('defaults reminders off and deduplicates concurrent reads, two slots and restarts', async () => {
    const s = setup()
    expect((await s.service.read(s.args, s.context)).reminder).toBe(false)
    s.service.setReminders({ ...s.watch, enabled: true }, s.context)
    const notices = await Promise.all([s.service.read(s.args, s.context), s.service.read(s.args, s.context)])
    expect(notices.filter(result => result.reminder)).toHaveLength(1)
    expect(s.read).toHaveBeenCalledTimes(1)
    await s.service.read({ ...s.args, slot: 'official', reminders: true }, s.context)
    s.service.stop(s.watch, s.context)
    await s.service.read({ ...s.args, watchId: 'watch-2', reminders: true }, s.context)
    expect(s.notify).toHaveBeenCalledTimes(1)
    await s.service.open({ ...s.open, watchId: 'watch-2' }, s.context)
    expect(s.openExternal).toHaveBeenCalledExactlyOnceWith('https://live.bilibili.com/21452505')
  })
  it('rejects untrusted context, extra parameters, stale activity and wrong room', async () => {
    const s = setup()
    await expect(s.service.read(s.args, {})).rejects.toMatchObject({ code: 'forbidden' })
    await expect(s.service.read({ ...s.args, input: 'https://evil.example/6' }, s.context)).rejects.toThrow()
    await expect(s.service.handlers().readBilibiliLottery({ ...s.args, url: 'evil' } as typeof s.args, s.context)).rejects.toThrow()
    await s.service.read(s.args, s.context)
    await expect(s.service.open({ ...s.open, room: '21452506' }, s.context)).rejects.toMatchObject({ code: 'room-changed' })
    await expect(s.service.open({ ...s.open, activityId: '772' }, s.context)).rejects.toThrow()
    await expect(s.service.open(s.open, { senderId: 2 })).rejects.toThrow()
    expect(s.openExternal).not.toHaveBeenCalled()
  })
  it('cancels ignored-signal requests, refuses reused tokens and suppresses late notices after a room switch', async () => {
    let finish!: (value: ReturnType<typeof parseBilibiliLottery>) => void
    const read = vi.fn<BilibiliLotteryDeps['read']>(async () => new Promise(resolve => { finish = resolve }))
    const s = setup(read)
    const old = s.service.read({ ...s.args, reminders: true }, s.context)
    const rejected = expect(old).rejects.toMatchObject({ code: 'cancelled' })
    await Promise.resolve()
    s.service.stop(s.watch, s.context)
    expect(read.mock.calls[0]?.[1]?.aborted).toBe(true)
    finish(parseBilibiliLottery(bilibiliLotteryFixture(), '21452505', NOW))
    await rejected
    await expect(s.service.read(s.args, s.context)).rejects.toThrow()
    expect(s.notify).not.toHaveBeenCalled()
    read.mockResolvedValue(parseBilibiliLottery(bilibiliLotteryFixture({ room_id: 21452506 }), '21452506', NOW))
    expect((await s.service.read({ ...s.args, input: '7', watchId: 'watch-2' }, s.context)).room).toBe('21452506')
    await expect(s.service.read({ ...s.args, input: '8', watchId: 'watch-2' }, s.context)).rejects.toThrow()
  })
  it('honors a reminder toggle during reads, refuses expired entries and allows a new activity notice', async () => {
    let finish!: (value: ReturnType<typeof parseBilibiliLottery>) => void
    const s = setup(vi.fn<BilibiliLotteryDeps['read']>(async () => new Promise(resolve => { finish = resolve })))
    const pending = s.service.read({ ...s.args, reminders: true }, s.context)
    await Promise.resolve()
    s.service.setReminders({ ...s.watch, enabled: false }, s.context)
    finish(parseBilibiliLottery(bilibiliLotteryFixture(), '21452505', NOW))
    expect((await pending).reminder).toBe(false)
    s.clock.now += 6000
    s.read.mockResolvedValue(parseBilibiliLottery(bilibiliLotteryFixture({ id: 772 }), '21452505', s.clock.now))
    s.service.setReminders({ ...s.watch, enabled: true }, s.context)
    expect((await s.service.read(s.args, s.context)).reminder).toBe(true)
    await expect(s.service.open(s.open, s.context)).rejects.toThrow()
    s.clock.now += 66_000
    await expect(s.service.open({ ...s.open, activityId: '772' }, s.context)).rejects.toThrow()
  })
  it.each([{ lot_status: 2 }, { current_timestamp: undefined }, { time: 0 }])('does not notify ended or unclocked metadata %j', async patch => {
    const s = setup(vi.fn(async () => parseBilibiliLottery(bilibiliLotteryFixture(patch), '21452505', NOW)))
    expect((await s.service.read({ ...s.args, reminders: true }, s.context)).reminder).toBe(false)
    expect(s.notify).not.toHaveBeenCalled()
  })
  it('allows the fixed official fallback for login-required or empty activity, bound to the current null ID', async () => {
    const s = setup(vi.fn(async () => parseBilibiliLottery({ code: -101 }, '21452505', NOW)))
    await s.service.read(s.args, s.context)
    await s.service.open({ ...s.open, activityId: null }, s.context)
    expect(s.openExternal).toHaveBeenCalledExactlyOnceWith('https://live.bilibili.com/21452505')
    await expect(s.service.open(s.open, s.context)).rejects.toThrow()
  })
  it('retires leases on owner release, authentication changes and disposal', async () => {
    const s = setup()
    await s.service.read(s.args, s.context)
    s.service.releaseSender(1)
    await expect(s.service.read(s.args, s.context)).rejects.toThrow()
    await s.service.read({ ...s.args, watchId: 'watch-2' }, s.context)
    s.service.invalidate()
    await expect(s.service.open({ ...s.open, watchId: 'watch-2' }, s.context)).rejects.toThrow()
    s.service.dispose()
    await expect(s.service.read(s.args, s.context)).rejects.toMatchObject({ code: 'service-closed' })
  })
  it('bounds a hung provider as not-available without retiring the watch until lease expiry', async () => {
    vi.useFakeTimers()
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(milliseconds => {
      const controller = new AbortController()
      setTimeout(() => controller.abort(), milliseconds)
      return controller.signal
    })
    const s = setup(vi.fn<BilibiliLotteryDeps['read']>(async () => new Promise(() => {})))
    const pending = s.service.read(s.args, s.context)
    const timedOut = expect(pending).rejects.toMatchObject({ code: 'not-available' })
    await vi.advanceTimersByTimeAsync(10_001)
    await timedOut
    s.clock.now += 66_000
    await expect(s.service.read(s.args, s.context)).rejects.toMatchObject({ code: 'cancelled' })
    s.read.mockResolvedValue(parseBilibiliLottery({ code: 0, data: null }, '21452505', s.clock.now))
    expect((await s.service.read({ ...s.args, watchId: 'resumed' }, s.context)).phase).toBe('empty')
  })

  it('invalidates only the target slot and rolls reminder deduplication via LRU eviction beyond 1024 entries', async () => {
    let activityId = 1
    const s = setup(vi.fn<BilibiliLotteryDeps['read']>(async () => parseBilibiliLottery(bilibiliLotteryFixture({ id: activityId }), '21452505', s.clock.now)))
    await s.service.read({ ...s.args, slot: 'official', watchId: 'official-watch' }, s.context)
    await s.service.read({ ...s.args, slot: 'commentary', watchId: 'commentary-watch', reminders: true }, s.context)
    s.service.invalidateSlot('official')
    await expect(s.service.read({ ...s.args, slot: 'official', watchId: 'official-watch' }, s.context)).rejects.toMatchObject({ code: 'cancelled' })
    // Commentary watch remains active after official slot invalidation.
    expect((await s.service.read({ ...s.args, slot: 'commentary', watchId: 'commentary-watch', reminders: true }, s.context)).room).toBe('21452505')
    // Fill past 1024 distinct activity IDs and verify notifications keep firing via LRU eviction.
    for (let i = 2; i <= 1030; i++) {
      activityId = i
      s.clock.now += 6_000
      const snap = await s.service.read({ ...s.args, slot: 'commentary', watchId: 'commentary-watch', reminders: true }, s.context)
      expect(snap.reminder).toBe(true)
    }
    expect(s.notify).toHaveBeenCalledTimes(1030)
  })

  it('delegates plugin-owned lottery reads through BilibiliLotteryService lifecycle with 0 builtin calls', async () => {
    const api = new FeatureApi()
    const relay = new DanmakuRelay()
    const opened: string[] = []
    let currentRoom = '21452505'
    let pluginCalls = 0
    let builtinCalls = 0
    const mockPlatformHost = {
      builtinPlatformsEnabled: false,
      isPluginOwned: (platform: string) => platform === 'bilibili',
      recordBuiltinCall: () => { builtinCalls += 1 },
      handleRoomFeature: vi.fn(async (platform: string, kind: string, args: unknown) => {
        expect(platform).toBe('bilibili')
        expect(kind).toBe('bilibili-lottery-read')
        pluginCalls += 1
        const input = (args as { input?: string }).input ?? currentRoom
        const now = Date.now()
        const raw = bilibiliLotteryFixture({
          room_id: Number(input),
          current_timestamp: Math.floor(now / 1000),
          time: 120,
        })
        return { handled: true as const, value: parseBilibiliLottery(raw, input, now) }
      }),
    } as unknown as PlatformHostRouter

    const sourceFor = (room: string): ResolvedStream => ({
      platform: 'bilibili',
      channel: room,
      sourceRoom: room,
      danmakuRoom: `bilibili:${room}`,
      url: 'https://d1--cn-gotcha01.bilivideo.com/live-bvc/test.m3u8',
      kind: 'hls',
      label: '原画',
      requiresProxy: false,
      qualities: [],
    })

    const roomFeatures = registerPlatformRoomFeatures({
      api,
      relay,
      proxy: resolveConfig({}).proxy,
      source: role => (role === 'commentary' ? sourceFor(currentRoom) : null),
      openExternal: async url => { opened.push(url) },
      network: () => ({ route: async () => ({ kind: 'direct' as const }) }),
      bilibiliCookieHeader: async () => { throw new Error('builtin cookie header must not be called') },
      bilibiliAccount: async () => { throw new Error('builtin account must not be called') },
      enabled: true,
      platformHost: mockPlatformHost,
    })

    try {
      const ctx = { senderId: 7 }
      const first = await api.invoke('readBilibiliLottery', { slot: 'commentary', watchId: 'w1', input: '21452505', reminders: false }, ctx)
      expect(first).toMatchObject({ ok: true, value: { room: '21452505', phase: 'ongoing', activity: { id: '771' }, reminder: false } })

      expect(await api.invoke('setBilibiliLotteryReminders', { slot: 'commentary', watchId: 'w1', enabled: true }, ctx)).toEqual({
        ok: true,
        value: { enabled: true },
      })
      expect(await api.invoke('readBilibiliLottery', { slot: 'commentary', watchId: 'w1', input: '21452505', reminders: false }, ctx)).toMatchObject({
        ok: true,
        value: { room: '21452505', phase: 'ongoing', reminder: true },
      })
      expect(await api.invoke('readBilibiliLottery', { slot: 'commentary', watchId: 'w1', input: '21452505', reminders: false }, ctx)).toMatchObject({
        ok: true,
        value: { room: '21452505', phase: 'ongoing', reminder: false },
      })

      expect(await api.invoke('openBilibiliLotteryRoom', { slot: 'commentary', watchId: 'w1', room: '21452505', activityId: '771' }, ctx)).toEqual({
        ok: true,
        value: { opened: true },
      })
      expect(opened).toEqual(['https://live.bilibili.com/21452505'])

      currentRoom = '21452506'
      roomFeatures.sourceChanged('commentary')
      expect(await api.invoke('openBilibiliLotteryRoom', { slot: 'commentary', watchId: 'w1', room: '21452505', activityId: '771' }, ctx))
        .toMatchObject({ ok: false, code: 'room-changed' })
      expect(await api.invoke('readBilibiliLottery', { slot: 'commentary', watchId: 'w1', input: '21452506', reminders: false }, ctx))
        .toMatchObject({ ok: false, code: 'cancelled' })

      expect(pluginCalls).toBe(1)
      expect(builtinCalls).toBe(0)
    } finally {
      roomFeatures.dispose()
      relay.closeAll()
      api.dispose()
    }
  })
})
