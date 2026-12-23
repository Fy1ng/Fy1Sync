import { afterEach, describe, expect, it, vi } from 'vitest'
import { SavedRoomsStore, type SavedRoomsStorage } from './savedRooms'
import { SavedRoomsMonitor, type RoomMetadataCollector } from './savedRoomsMonitor'
import type { SavedRoomMetadata } from './featureContracts'

const NOW = Date.parse('2026-11-15T00:00:00Z')
const metadata = (patch: Partial<SavedRoomMetadata> = {}): SavedRoomMetadata => ({ roomId: '100', url: 'https://www.douyu.com/100',
  nickname: '测试主播', title: '新直播标题', status: 'live', avatarUrl: null, coverUrl: null, collectedAt: NOW,
  lastStartedAt: NOW - 60_000, startTimeSource: 'platform', ...patch })
const monitors: SavedRoomsMonitor[] = []
function pendingMetadata() {
  let resolve!: (value: SavedRoomMetadata) => void, reject!: (reason: Error) => void
  const promise = new Promise<SavedRoomMetadata>((complete, fail) => { resolve = complete; reject = fail })
  return { promise, resolve, reject }
}

function setup() {
  vi.useFakeTimers(); vi.setSystemTime(NOW)
  let raw: SavedRoomsStorage | undefined
  let notifications: unknown
  let sequence = 0
  const storage = { load: () => structuredClone(raw), save: (next: SavedRoomsStorage) => { raw = structuredClone(next) } }
  const notificationStore = { load: () => notifications, save: (next: unknown) => { notifications = next } }
  const store = new SavedRoomsStore('', { store: storage, notificationStore, id: () => `id-${++sequence}` })
  const room = store.save({ role: 'official', platform: 'douyu', input: '100', label: '原始收藏' })
  const collect = vi.fn<RoomMetadataCollector>(async () => metadata({ collectedAt: Date.now() }))
  const changed = vi.fn(), live = vi.fn()
  const monitor = new SavedRoomsMonitor({ store, collect, changed, live })
  monitors.push(monitor)
  const sample = async (status: SavedRoomMetadata['status'], elapsed: number, patch: Partial<SavedRoomMetadata> = {}) => {
    vi.setSystemTime(NOW + elapsed)
    collect.mockResolvedValueOnce(metadata({ status, collectedAt: Date.now(), ...patch }))
    await monitor.refresh()
  }
  return { store, room, collect, monitor, changed, live, sample, reload: () => new SavedRoomsStore('', { store: storage, notificationStore }) }
}
afterEach(() => { monitors.splice(0).forEach(monitor => monitor.dispose()); vi.useRealTimers() })

describe('saved room metadata lifecycle', () => {
  it('does not claim there is previous metadata when the first refresh fails', async () => {
    const f = setup()
    f.collect.mockRejectedValueOnce(new Error('upstream timeout'))
    await f.monitor.refresh()
    expect(f.store.list()[0]).toMatchObject({ lastAttemptAt: NOW, refreshError: '暂未获取直播状态，可稍后刷新' })
    expect(f.store.list()[0]!.metadata).toBeUndefined()
    expect(f.reload().list()).toEqual(f.store.list())
  })

  it('retains the full successful snapshot across failure and restart, then replaces it on success', async () => {
    const f = setup()
    await f.monitor.refresh()
    const first = f.store.list()[0]!.metadata
    vi.setSystemTime(NOW + 16_000)
    f.collect.mockRejectedValueOnce(new Error('upstream timeout with sensitive details'))
    await f.monitor.refresh()
    expect(f.store.list()[0]).toMatchObject({ metadata: first, lastAttemptAt: NOW + 16_000, refreshError: '更新失败，显示上次信息' })
    expect(f.reload().list()).toEqual(f.store.list())
    vi.setSystemTime(NOW + 32_000)
    f.collect.mockResolvedValueOnce(metadata({ title: '下一场直播', status: 'offline', collectedAt: Date.now() }))
    await f.monitor.refresh()
    expect(f.store.list()[0]).toMatchObject({ metadata: { title: '下一场直播', status: 'offline' }, refreshError: null })
  })

  it('distinguishes local observations from platform times and preserves the last broadcast after going offline', async () => {
    const f = setup()
    f.collect.mockResolvedValueOnce(metadata({ status: 'offline', lastStartedAt: null, startTimeSource: null }))
    await f.monitor.refresh()
    expect(f.store.list()[0]!.metadata!.lastStartedAt).toBeNull()
    vi.setSystemTime(NOW + 20_000)
    f.collect.mockResolvedValueOnce(metadata({ collectedAt: Date.now(), lastStartedAt: null, startTimeSource: null }))
    await f.monitor.refresh()
    expect(f.store.list()[0]!.metadata).toMatchObject({ lastStartedAt: NOW + 20_000, startTimeSource: 'observed' })
    vi.setSystemTime(NOW + 40_000)
    f.collect.mockResolvedValueOnce(metadata({ collectedAt: Date.now(), status: 'offline', lastStartedAt: null, startTimeSource: null }))
    await f.monitor.refresh()
    expect(f.store.list()[0]!.metadata).toMatchObject({ lastStartedAt: NOW + 20_000, startTimeSource: 'observed', status: 'offline' })
  })

  it('joins duplicate requests across roles and enforces the manual refresh interval', async () => {
    const f = setup()
    f.store.save({ role: 'commentary', platform: 'douyu', input: 'https://www.douyu.com/100', label: '解说' })
    await Promise.all([f.monitor.refresh(), f.monitor.refresh()])
    expect(f.collect).toHaveBeenCalledTimes(1)
    expect(f.store.list().every(room => room.metadata?.nickname === '测试主播')).toBe(true)
    await f.monitor.refresh()
    expect(f.collect).toHaveBeenCalledTimes(1)
  })

  it('refreshes distinct YouTube stage videos on the same channel independently without merging or cross-overwriting', async () => {
    const f = setup()
    f.store.remove({ id: f.room.id })
    const channelId = 'UC1234567890123456789012'
    const channelUrl = `https://www.youtube.com/channel/${channelId}/live`
    const stageA = f.store.save({ role: 'official', platform: 'youtube', input: 'https://www.youtube.com/watch?v=StageA12345', label: 'A 舞台' })
    const stageB = f.store.save({ role: 'official', platform: 'youtube', input: 'https://www.youtube.com/watch?v=StageB67890', label: 'B 舞台' })
    // Seed stage A with legacy polluted channel URL metadata to ensure monitor keys stay isolated by video ID.
    f.store.recordAttempt(stageA.id, NOW - 60_000, metadata({ roomId: channelId, url: channelUrl, nickname: 'PGL', title: '旧 A 标题', collectedAt: NOW - 60_000, lastStartedAt: null, startTimeSource: null }))
    f.collect.mockImplementation(async room => {
      if (room.input.includes('StageA12345')) {
        return metadata({ roomId: channelId, url: 'https://www.youtube.com/watch?v=StageA12345', nickname: 'PGL', title: 'PGL Stream A', collectedAt: Date.now() })
      }
      return metadata({ roomId: channelId, url: 'https://www.youtube.com/watch?v=StageB67890', nickname: 'PGL', title: 'PGL Stream B', collectedAt: Date.now() })
    })

    const refresh = f.monitor.refresh()
    await vi.advanceTimersByTimeAsync(1_000)
    await refresh

    expect(f.collect).toHaveBeenCalledTimes(2)
    const rooms = f.store.list()
    expect(rooms).toHaveLength(2)
    expect(rooms.find(room => room.id === stageA.id)?.metadata).toMatchObject({ url: 'https://www.youtube.com/watch?v=StageA12345', title: 'PGL Stream A' })
    expect(rooms.find(room => room.id === stageB.id)?.metadata).toMatchObject({ url: 'https://www.youtube.com/watch?v=StageB67890', title: 'PGL Stream B' })
  })

  it('polls without an open panel when live notices are enabled and backs off after errors', async () => {
    const f = setup()
    f.store.setNotify({ id: f.room.id, notify: true })
    f.monitor.start()
    await vi.advanceTimersByTimeAsync(1000)
    expect(f.collect).toHaveBeenCalledTimes(1)
    f.collect.mockRejectedValue(new Error('offline network'))
    await vi.advanceTimersByTimeAsync(60_000)
    expect(f.collect).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(f.collect).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(f.collect).toHaveBeenCalledTimes(3)
    expect(f.store.list()[0]!.metadata!.nickname).toBe('测试主播')
  })

  it('rearms reminder polling when a panel closes during an active refresh', async () => {
    const f = setup()
    f.store.setNotify({ id: f.room.id, notify: true })
    const active = pendingMetadata()
    f.collect.mockReturnValueOnce(active.promise)
    f.monitor.setPanelOpen(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(f.collect).toHaveBeenCalledTimes(1)

    f.monitor.setPanelOpen(false)
    active.resolve(metadata())
    await vi.advanceTimersByTimeAsync(121_000)
    expect(f.collect).toHaveBeenCalledTimes(3)
  })

  it('rearms after a failed active refresh when the favorites change', async () => {
    const f = setup()
    f.store.setNotify({ id: f.room.id, notify: true })
    const active = pendingMetadata()
    f.collect.mockReturnValueOnce(active.promise)
    f.monitor.start()
    await vi.advanceTimersByTimeAsync(1000)
    expect(f.collect).toHaveBeenCalledTimes(1)

    f.store.save({ role: 'official', platform: 'douyu', input: '100', label: '新收藏名' })
    f.monitor.changed()
    active.reject(new Error('upstream timeout'))
    await vi.advanceTimersByTimeAsync(60_001)
    expect(f.collect).toHaveBeenCalledTimes(2)
    f.monitor.dispose()
    await vi.advanceTimersByTimeAsync(121_000)
    expect(f.collect).toHaveBeenCalledTimes(2)
  })

  it('pauses background polling when notices are off and the panel is closed, waking when opened or enabled', async () => {
    const f = setup()
    const nonNotified = f.store.save({ role: 'official', platform: 'bilibili', input: '200', label: '未开启提醒' })
    f.monitor.start()
    await vi.advanceTimersByTimeAsync(300_000)
    expect(f.collect).not.toHaveBeenCalled()

    // Opening the panel wakes polling for all saved rooms; closing pauses it again.
    f.monitor.setPanelOpen(true)
    await vi.advanceTimersByTimeAsync(1500)
    expect(f.collect).toHaveBeenCalledTimes(2)
    f.monitor.setPanelOpen(false)
    await vi.advanceTimersByTimeAsync(300_000)
    expect(f.collect).toHaveBeenCalledTimes(2)

    // Enabling a room's live notice polls only that notified room while the panel stays closed.
    f.store.setNotify({ id: f.room.id, notify: true })
    f.monitor.changed()
    await vi.advanceTimersByTimeAsync(1000)
    expect(f.collect).toHaveBeenCalledTimes(3)
    expect(f.collect.mock.calls.at(-1)?.[0].id).not.toBe(nonNotified.id)
  })

  it('coalesces multi-room refresh persistence into a single async batch write', async () => {
    vi.useFakeTimers(); vi.setSystemTime(NOW)
    let raw: SavedRoomsStorage | undefined
    let seq = 0
    const save = vi.fn((next: SavedRoomsStorage) => { raw = structuredClone(next) })
    const saveAsync = vi.fn(async (next: SavedRoomsStorage) => { raw = structuredClone(next) })
    const store = new SavedRoomsStore('', { store: { load: () => structuredClone(raw), save, saveAsync }, id: () => `b-${++seq}` })
    for (let i = 1; i <= 6; i++) store.save({ role: 'official', platform: 'douyu', input: String(100 + i), label: `房间${i}` })
    save.mockClear()
    const monitor = new SavedRoomsMonitor({
      store,
      collect: async room => metadata({ roomId: room.input, url: `https://www.douyu.com/${room.input}`, collectedAt: Date.now() }),
      changed: () => {},
    })
    monitors.push(monitor)
    const refresh = monitor.refresh()
    await vi.advanceTimersByTimeAsync(5_000)
    await refresh
    expect(save).not.toHaveBeenCalled()
    expect(saveAsync.mock.calls.length).toBeLessThanOrEqual(2)
    expect(raw?.rooms).toHaveLength(6)
    expect(raw?.rooms.every(room => room.metadata?.status === 'live')).toBe(true)
  })

  it('does not resurrect a removed favorite or update after disposal', async () => {
    const f = setup()
    const active = pendingMetadata()
    f.collect.mockReturnValueOnce(active.promise)
    const pending = f.monitor.refresh()
    await vi.advanceTimersByTimeAsync(0)
    f.store.remove({ id: f.room.id })
    active.resolve(metadata())
    await pending
    expect(f.store.list()).toEqual([])
    expect(f.reload().list()).toEqual([])
    f.monitor.dispose()
    await f.monitor.refresh()
    expect(f.collect).toHaveBeenCalledTimes(1)
  })

  it('bounds an uncooperative provider and cancels shutdown promptly', async () => {
    const f = setup()
    f.collect.mockImplementation(() => new Promise(() => {}))
    const pending = f.monitor.refresh()
    await vi.advanceTimersByTimeAsync(0)
    f.monitor.dispose()
    await pending
    expect(f.store.list()[0]!.metadata).toBeUndefined()
    expect(f.changed).not.toHaveBeenCalled()
  })

  it('avoids overlapping poll chains when changed() fires during an in-flight automatic refresh and skips 1Hz idle churn', async () => {
    const f = setup()
    const listSpy = vi.spyOn(f.store, 'peek')
    f.store.setNotify({ id: f.room.id, notify: true })
    let release!: (value: SavedRoomMetadata) => void
    f.collect.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
    f.monitor.start()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(f.collect).toHaveBeenCalledTimes(1)
    // Calling changed() while automatic refresh is in flight must not create a second overlapping timer chain.
    f.monitor.changed()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(f.collect).toHaveBeenCalledTimes(1)
    release(metadata({ collectedAt: Date.now() }))
    await vi.advanceTimersByTimeAsync(0)
    listSpy.mockClear()
    // Over the next 55s idle window before the 60s due time, no 1Hz polling churn runs.
    await vi.advanceTimersByTimeAsync(55_000)
    expect(listSpy).not.toHaveBeenCalled()
  })
})

describe('saved room live notices', () => {
  it.each(['offline', 'replay'] as const)('notifies once for a recent %s to live transition', async status => {
    const f = setup()
    f.store.setNotify({ id: f.room.id, notify: true })
    await f.sample(status, 0)
    await f.sample('live', 600_000)
    await f.sample('live', 620_000)
    expect(f.live).toHaveBeenCalledExactlyOnceWith({ id: f.room.id, platform: 'douyu', name: '测试主播', title: '新直播标题', avatarUrl: null,
      url: 'https://www.douyu.com/100', at: NOW + 600_000 })
  })

  it('does not notify when the favorite is disabled', async () => {
    const f = setup()
    await f.sample('offline', 0)
    await f.sample('live', 20_000)
    expect(f.live).not.toHaveBeenCalled()
  })

  it.each(['startup', 'resume'])('does not notify from a stale offline snapshot on %s', async scenario => {
    const f = setup()
    f.store.setNotify({ id: f.room.id, notify: true })
    if (scenario === 'startup') f.store.recordAttempt(f.room.id, NOW, metadata({ status: 'offline' }))
    else await f.sample('offline', 0)
    vi.setSystemTime(NOW + 600_001)
    await f.monitor.refresh(undefined, true)
    expect(f.store.list()[0]!.metadata?.status).toBe('live')
    expect(f.live).not.toHaveBeenCalled()
  })

  it.each(['missing', 'unknown'] as const)('does not notify when the preceding snapshot is %s', async previous => {
    const f = setup()
    f.store.setNotify({ id: f.room.id, notify: true })
    if (previous === 'unknown') await f.sample(previous, 0)
    await f.sample('live', 20_000)
    expect(f.live).not.toHaveBeenCalled()
  })

  it('still notifies after a failed attempt following a recent offline snapshot', async () => {
    const f = setup()
    f.store.setNotify({ id: f.room.id, notify: true })
    await f.sample('offline', 0)
    vi.setSystemTime(NOW + 20_000)
    f.collect.mockRejectedValueOnce(new Error('offline network'))
    await f.monitor.refresh()
    expect(f.store.list()[0]?.refreshError).toBeTruthy()
    await f.sample('live', 40_000)
    expect(f.live).toHaveBeenCalledTimes(1)
  })

  it('extends the three-minute cooldown on every live observation', async () => {
    const f = setup()
    f.store.setNotify({ id: f.room.id, notify: true })
    await f.sample('offline', 0)
    await f.sample('live', 20_000, { lastStartedAt: NOW + 20_000 })
    await f.sample('live', 40_000, { lastStartedAt: NOW + 20_000 })
    await f.sample('offline', 60_000)
    await f.sample('live', 220_000, { lastStartedAt: NOW + 220_000 })
    expect(f.live).toHaveBeenCalledTimes(1)
    await f.sample('offline', 240_000)
    await f.sample('live', 400_001, { lastStartedAt: NOW + 400_000 })
    expect(f.live).toHaveBeenCalledTimes(2)
  })

  it('deduplicates the same broadcast lastStartedAt across a >3m stream drop', async () => {
    const f = setup()
    const startedAt = NOW + 20_000
    f.store.setNotify({ id: f.room.id, notify: true })
    await f.sample('offline', 0, { lastStartedAt: null, startTimeSource: null })
    await f.sample('live', 20_000, { lastStartedAt: startedAt, startTimeSource: 'platform' })
    expect(f.live).toHaveBeenCalledTimes(1)
    // Streamer briefly disconnects for 4 minutes (> 3m cooldown) during the same broadcast.
    await f.sample('offline', 80_000, { lastStartedAt: startedAt, startTimeSource: 'platform' })
    await f.sample('live', 340_000, { lastStartedAt: startedAt, startTimeSource: 'platform' })
    expect(f.live).toHaveBeenCalledTimes(1)
    // A genuinely new broadcast later with a new start time notifies again.
    await f.sample('offline', 400_000, { lastStartedAt: startedAt, startTimeSource: 'platform' })
    await f.sample('live', 650_000, { lastStartedAt: NOW + 650_000, startTimeSource: 'platform' })
    expect(f.live).toHaveBeenCalledTimes(2)
  })

  it('remembers a disabled live observation when the room resolves to a canonical key', async () => {
    const f = setup(), canonical = { roomId: '101', url: 'https://www.douyu.com/101' }
    await f.sample('live', 0, canonical)
    f.store.setNotify({ id: f.room.id, notify: true })
    await f.sample('offline', 20_000, canonical)
    await f.sample('live', 40_000, canonical)
    expect(f.live).not.toHaveBeenCalled()
  })

  it.each([false, true])('notifies once across two roles when the other favorite is enabled (first enabled: %s)', async notify => {
    const f = setup()
    await f.sample('offline', 0)
    vi.setSystemTime(NOW + 1)
    const commentary = f.store.save({ role: 'commentary', platform: 'douyu', input: 'https://www.douyu.com/100', label: '解说' })
    f.store.setNotify({ id: commentary.id, notify: true })
    if (notify) f.store.setNotify({ id: f.room.id, notify: true })
    await f.sample('live', 20_000, { nickname: '' })
    expect(f.collect).toHaveBeenCalledTimes(2)
    expect(f.live).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: commentary.id, name: '解说' }))
  })

  it('persists and broadcasts a successful snapshot even if the notice throws', async () => {
    const f = setup()
    f.store.setNotify({ id: f.room.id, notify: true })
    await f.sample('offline', 0)
    f.live.mockImplementation(() => { throw new Error('notification unavailable') })
    f.changed.mockClear()
    await f.sample('live', 20_000)
    expect(f.live).toHaveBeenCalledTimes(1)
    const saved = f.reload().list()
    expect(saved[0]).toMatchObject({ metadata: { status: 'live' }, refreshError: null })
    expect(f.changed).toHaveBeenCalledExactlyOnceWith(saved)
  })

  it('does not spin on 0ms timers when waitReady fails and applies bounded backoff on timeout', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)

    // Case A: waitReady returns `{ ok: false, reason: 'failed' }` -> 1 call per explicit trigger, ZERO spin loop!
    let rawA: SavedRoomsStorage | undefined
    const storeA = new SavedRoomsStore('', {
      store: { load: () => structuredClone(rawA), save: (next: SavedRoomsStorage) => { rawA = structuredClone(next) } },
      notificationStore: { load: () => undefined, save: () => {} },
      id: () => 'fail-room-1',
    })
    const roomA = storeA.save({ role: 'official', platform: 'douyu', input: '100', label: '失败屏障测试' })
    storeA.setNotify({ id: roomA.id, notify: true })
    const collectA = vi.fn<RoomMetadataCollector>(async () => metadata({ collectedAt: Date.now() }))
    const waitReadyA = vi.fn(async () => ({ ok: false as const, reason: 'failed' as const, message: 'catalog failed' }))
    const monitorA = new SavedRoomsMonitor({ store: storeA, collect: collectA, changed: () => {}, waitReady: waitReadyA })
    monitors.push(monitorA)

    monitorA.start()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(waitReadyA).toHaveBeenCalledTimes(1)
    expect(collectA).toHaveBeenCalledTimes(0)

    monitorA.setPanelOpen(true)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(waitReadyA).toHaveBeenCalledTimes(2)
    expect(collectA).toHaveBeenCalledTimes(0)

    monitorA.changed()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(waitReadyA).toHaveBeenCalledTimes(3)
    expect(collectA).toHaveBeenCalledTimes(0)

    monitorA.resumePlatform('douyu')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(waitReadyA).toHaveBeenCalledTimes(4)
    expect(collectA).toHaveBeenCalledTimes(0)

    // Case B: waitReady returns `{ ok: false, reason: 'timeout' }` -> backs off by 5_000ms instead of 0ms spin, and recovers when ready!
    let rawB: SavedRoomsStorage | undefined
    const storeB = new SavedRoomsStore('', {
      store: { load: () => structuredClone(rawB), save: (next: SavedRoomsStorage) => { rawB = structuredClone(next) } },
      notificationStore: { load: () => undefined, save: () => {} },
      id: () => 'timeout-room-1',
    })
    const roomB = storeB.save({ role: 'official', platform: 'douyu', input: '100', label: '超时屏障测试' })
    storeB.setNotify({ id: roomB.id, notify: true })
    const collectB = vi.fn<RoomMetadataCollector>(async () => metadata({ collectedAt: Date.now() }))
    let readyNow = false
    const waitReadyB = vi.fn(async () => (
      readyNow
        ? { ok: true as const }
        : { ok: false as const, reason: 'timeout' as const, message: 'still initializing' }
    ))
    const monitorB = new SavedRoomsMonitor({ store: storeB, collect: collectB, changed: () => {}, waitReady: waitReadyB })
    monitors.push(monitorB)

    monitorB.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(waitReadyB).toHaveBeenCalledTimes(1)
    expect(collectB).toHaveBeenCalledTimes(0)

    await vi.advanceTimersByTimeAsync(4_999)
    expect(waitReadyB).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(waitReadyB).toHaveBeenCalledTimes(2)
    expect(collectB).toHaveBeenCalledTimes(0)

    await vi.advanceTimersByTimeAsync(4_999)
    expect(waitReadyB).toHaveBeenCalledTimes(2)
    readyNow = true
    await vi.advanceTimersByTimeAsync(1)
    expect(waitReadyB).toHaveBeenCalledTimes(3)
    expect(collectB).toHaveBeenCalledTimes(1)
  })
})
