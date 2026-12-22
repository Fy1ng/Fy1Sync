import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FEATURE_METHODS } from './featureContracts'
import type { SavedRoomMetadata } from './featureContracts'
import { SavedRoomsStore, type SavedRoomsOptions, type SavedRoomsStorage } from './savedRooms'

const runtime = path.resolve(os.tmpdir())
const roots: string[] = []
const source = { role: 'official' as const, input: '6657', platform: 'douyu', label: '赛事直播' }

function fixture(options: SavedRoomsOptions = {}) {
  fs.mkdirSync(runtime, { recursive: true })
  const root = fs.mkdtempSync(path.join(runtime, 'saved-rooms-test-'))
  roots.push(root)
  let sequence = 0, time = 1000
  const create = () => new SavedRoomsStore(root, { id: () => `id-${++sequence}`, now: () => time++, ...options })
  return {
    root, file: path.join(root, 'rooms', 'saved.json'), notifications: path.join(root, 'rooms', 'saved-room-notifications.json'),
    orderFile: path.join(root, 'rooms', 'saved-room-order.json'), create, store: create(),
  }
}

function pauseAsyncWrite() {
  let markOpened!: () => void, resume!: () => void
  const opened = new Promise<void>(resolve => { markOpened = resolve })
  const paused = new Promise<void>(resolve => { resume = resolve })
  const open = fs.promises.open.bind(fs.promises)
  vi.spyOn(fs.promises, 'open').mockImplementationOnce(async (...args) => {
    const handle = await open(...args)
    markOpened()
    await paused
    return handle
  })
  return { opened, resume }
}

afterEach(() => {
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) {
    if (path.dirname(root) !== runtime || !path.basename(root).startsWith('saved-rooms-test-')) throw new Error('Unexpected test directory')
    fs.rmSync(root, { recursive: true, force: true })
  }
})

describe('saved room storage', () => {
  it('persists and detaches successful metadata, retaining it through a failed attempt', () => {
    const f = fixture(), room = f.store.save(source)
    const metadata: SavedRoomMetadata = { roomId: '6657', url: 'https://www.douyu.com/6657', nickname: '主播', title: '上次标题',
      avatarUrl: '/room-image/' + 'a'.repeat(64) + '.png', coverUrl: null, status: 'offline',
      lastStartedAt: 1000, startTimeSource: 'platform', collectedAt: 2000 }
    f.store.recordAttempt(room.id, 2000, metadata)
    metadata.title = '外部修改'
    f.store.list()[0]!.metadata!.nickname = '外部修改'
    f.store.recordAttempt(room.id, 3000, '本次请求失败')
    expect(f.create().list()[0]).toMatchObject({ metadata: { title: '上次标题', nickname: '主播', status: 'offline' }, lastAttemptAt: 3000, refreshError: '本次请求失败' })
  })

  it('coalesces deferred metadata attempts into a single async batch save', async () => {
    let persisted: SavedRoomsStorage | undefined
    const save = vi.fn((next: SavedRoomsStorage) => { persisted = structuredClone(next) })
    const saveAsync = vi.fn(async (next: SavedRoomsStorage) => { persisted = structuredClone(next) })
    const f = fixture({ store: { load: () => structuredClone(persisted), save, saveAsync } })
    const r1 = f.store.save({ ...source, input: '101' })
    const r2 = f.store.save({ ...source, input: '102' })
    save.mockClear()
    f.store.recordAttempt(r1.id, 2000, '失败一', { deferPersist: true })
    f.store.recordAttempt(r2.id, 2001, '失败二', { deferPersist: true })
    expect(save).not.toHaveBeenCalled()
    expect(saveAsync).not.toHaveBeenCalled()
    await f.store.flush()
    expect(save).not.toHaveBeenCalled()
    expect(saveAsync).toHaveBeenCalledTimes(1)
    expect(f.create().list().map(item => item.refreshError)).toEqual(['失败二', '失败一'])
  })

  it('does not overwrite a new favorite with an older deferred metadata snapshot', async () => {
    const f = fixture(), room = f.store.save(source)
    const pending = pauseAsyncWrite()
    f.store.recordAttempt(room.id, 2000, '失败', { deferPersist: true })
    const flush = f.store.flush()
    const added = await Promise.race([pending.opened, flush]).then(() => {
      try { return f.store.save({ ...source, input: '1234' }) }
      finally { pending.resume() }
    })
    await flush

    expect(f.create().list()).toEqual([added, { ...room, lastAttemptAt: 2000, refreshError: '失败' }])
    expect(fs.readdirSync(path.dirname(f.file))).toEqual(['saved.json'])
  })

  it('keeps a confirmed removal and notification change during an async write', async () => {
    const f = fixture(), room = f.store.save(source)
    const removed = f.store.save({ ...source, input: '1234' })
    f.store.setNotify({ id: removed.id, notify: true })
    const pending = pauseAsyncWrite()
    f.store.recordAttempt(room.id, 2000, '失败', { deferPersist: true })
    const flush = f.store.flush()
    await Promise.race([pending.opened, flush]).then(() => {
      try {
        f.store.remove({ id: removed.id })
        f.store.setNotify({ id: room.id, notify: true })
      } finally { pending.resume() }
    })
    await flush

    expect(f.create().list()).toEqual([{ ...room, lastAttemptAt: 2000, refreshError: '失败', notify: true }])
    expect(JSON.parse(fs.readFileSync(f.notifications, 'utf8'))).toEqual({ version: 1, roomIds: [room.id] })
  })

  it('deduplicates canonical links before collection and aliases after authoritative resolution', async () => {
    const f = fixture()
    const first = f.store.save(source)
    expect(f.store.save({ ...source, input: 'https://www.douyu.com/6657?from=test' }).id).toBe(first.id)
    const canonical = f.store.save({ ...source, input: '6979222' })
    f.store.setNotify({ id: canonical.id, notify: true })
    expect(f.store.list()).toHaveLength(2)
    f.store.recordAttempt(first.id, 2000, { roomId: '6979222', url: 'https://www.douyu.com/6979222', nickname: '主播', title: '标题',
      avatarUrl: null, coverUrl: null, status: 'offline', lastStartedAt: null, startTimeSource: null, collectedAt: 2000 }, { deferPersist: true })
    await f.store.flush()
    expect(f.create().list()).toEqual([expect.objectContaining({ id: first.id, notify: true })])
    expect(JSON.parse(fs.readFileSync(f.notifications, 'utf8'))).toEqual({ version: 1, roomIds: [first.id] })
    expect(f.store.save({ ...source, input: '6979222' }).id).toBe(first.id)
  })

  it('keeps distinct YouTube stage videos separate while deduplicating same-video and same-channel aliases', () => {
    const f = fixture()
    const channelId = 'UC1234567890123456789012'
    const channelUrl = `https://www.youtube.com/channel/${channelId}/live`
    const stageA = f.store.save({ role: 'official', platform: 'youtube', input: 'https://youtu.be/StageA12345', label: 'A 舞台' })
    const stageB = f.store.save({ role: 'official', platform: 'youtube', input: 'https://www.youtube.com/live/StageB67890', label: 'B 舞台' })
    // Same video in another URL format deduplicates immediately.
    expect(f.store.save({ role: 'official', platform: 'youtube', input: 'https://www.youtube.com/watch?v=StageA12345', label: 'A 舞台更新' }).id).toBe(stageA.id)
    expect(f.store.save({ role: 'official', platform: 'youtube', input: 'StageB67890', label: 'B 舞台更新' }).id).toBe(stageB.id)
    // Channel handle and canonical channel URL coexist with stage videos and deduplicate with each other on refresh.
    const handle = f.store.save({ role: 'official', platform: 'youtube', input: 'https://www.youtube.com/@PGL/live', label: 'PGL 主频道' })
    const direct = f.store.save({ role: 'official', platform: 'youtube', input: channelUrl, label: 'PGL 频道 ID' })
    expect(f.store.list()).toHaveLength(4)

    f.store.recordAttempt(stageA.id, 2000, {
      roomId: channelId, url: 'https://www.youtube.com/watch?v=StageA12345', nickname: 'PGL', title: 'PGL A 舞台',
      avatarUrl: null, coverUrl: null, status: 'live', lastStartedAt: null, startTimeSource: null, collectedAt: 2000,
    })
    f.store.recordAttempt(stageB.id, 2001, {
      roomId: channelId, url: 'https://www.youtube.com/watch?v=StageB67890', nickname: 'PGL', title: 'PGL B 舞台',
      avatarUrl: null, coverUrl: null, status: 'live', lastStartedAt: null, startTimeSource: null, collectedAt: 2001,
    })
    f.store.recordAttempt(handle.id, 2002, {
      roomId: channelId, url: channelUrl, nickname: 'PGL', title: 'PGL 主流',
      avatarUrl: null, coverUrl: null, status: 'live', lastStartedAt: null, startTimeSource: null, collectedAt: 2002,
    })

    const rooms = f.store.list()
    expect(rooms).toHaveLength(3)
    expect(rooms.map(room => room.id).sort()).toEqual([stageA.id, stageB.id, handle.id].sort())
    expect(rooms.some(room => room.id === direct.id)).toBe(false)
    // Even if legacy channel metadata arrives for a video favorite, it must not merge stage A/B or the channel entry.
    f.store.recordAttempt(stageA.id, 3000, {
      roomId: channelId, url: channelUrl, nickname: 'PGL', title: '旧兼容元数据',
      avatarUrl: null, coverUrl: null, status: 'live', lastStartedAt: null, startTimeSource: null, collectedAt: 3000,
    })
    expect(f.store.list()).toHaveLength(3)
    expect(f.store.save({ role: 'official', platform: 'youtube', input: channelUrl, label: '再次收藏频道' }).id).toBe(handle.id)
  })

  it('does not permit renderer-supplied snapshots or remote image paths', () => {
    const f = fixture()
    expect(() => f.store.save({ ...source, metadata: {} })).toThrow('收藏信息无效')
    const room = f.store.save(source)
    expect(() => f.store.recordAttempt(room.id, 2000, { roomId: '6657', url: 'https://www.douyu.com/6657', nickname: '主播', title: '标题',
      avatarUrl: 'https://evil.test/a.png', coverUrl: null, status: 'live', lastStartedAt: null, startTimeSource: null, collectedAt: 2000 })).toThrow('收藏信息无效')
    expect(f.store.list()[0]!.metadata).toBeUndefined()
  })

  it('registers all public methods in the IPC whitelist', () => {
    expect(FEATURE_METHODS).toEqual(expect.arrayContaining([
      'listSavedRooms', 'saveRoom', 'importSavedRooms', 'listFollowingSources', 'readFollowingChannels', 'cancelFollowingRead',
      'setSavedRoomNotify', 'setSavedRoomSystemNotice', 'setSavedRoomsPanelOpen', 'removeSavedRoom', 'reorderSavedRooms', 'refreshSavedRooms',
    ]))
  })

  it('persists privately, returns descending savedAt order and reloads without temporary files', () => {
    const f = fixture()
    expect(f.store.list()).toEqual([])
    const first = f.store.save(source)
    const second = f.store.save({ ...source, input: '1234' })
    expect(f.store.list()).toEqual([second, first])
    expect(f.create().list()).toEqual([second, first])
    expect(fs.readdirSync(path.dirname(f.file))).toEqual(['saved.json'])
  })

  it('deduplicates by role/platform/input and updates only the label on the original record', () => {
    const f = fixture()
    const first = f.store.save(source)
    expect(f.store.save({ ...source, label: '新名称' })).toEqual({ ...first, label: '新名称' })
    const commentary = f.store.save({ ...source, role: 'commentary' })
    expect(commentary.id).not.toBe(first.id)
    expect(f.store.list()).toHaveLength(2)
    expect(f.create().list()).toHaveLength(2)
  })

  it('keeps the v0.6.1 favorites schema while persisting and removing notification preferences', () => {
    const f = fixture(), room = f.store.save(source)
    const original = fs.readFileSync(f.file, 'utf8')
    expect(f.store.setNotify({ id: room.id, notify: true })).toEqual({ ...room, notify: true })
    expect(fs.readFileSync(f.file, 'utf8')).toBe(original)
    const saved = JSON.parse(original)
    const v061RoomFields = ['headers', 'id', 'input', 'label', 'lastAttemptAt', 'metadata', 'platform', 'refreshError', 'role', 'savedAt']
    expect(Object.keys(saved).sort()).toEqual(['rooms', 'version'])
    expect(saved.version).toBe(1)
    expect(saved.rooms).toEqual([room])
    for (const row of saved.rooms) {
      expect(v061RoomFields).toEqual(expect.arrayContaining(Object.keys(row)))
    }
    expect(JSON.parse(fs.readFileSync(f.notifications, 'utf8'))).toEqual({ version: 1, roomIds: [room.id] })

    const reloaded = f.create()
    expect(reloaded.list()).toEqual([{ ...room, notify: true }])
    expect(reloaded.setNotify({ id: room.id, notify: false })).toEqual(room)
    expect(f.create().list()).toEqual([room])
    expect(reloaded.setNotify({ id: room.id, notify: true }).notify).toBe(true)
    expect(reloaded.remove({ id: room.id })).toEqual({ removed: true })
    expect(JSON.parse(fs.readFileSync(f.notifications, 'utf8'))).toEqual({ version: 1, roomIds: [] })
    expect(f.create().list()).toEqual([])
  })

  it('migrates an inline notification flag when writing legacy favorites back', async () => {
    const f = fixture(), room = { ...source, id: 'old-room', savedAt: 1000 }
    fs.mkdirSync(path.dirname(f.file))
    fs.writeFileSync(f.file, JSON.stringify({ version: 1, rooms: [{ ...room, notify: true }] }))
    const loaded = f.create()
    expect(loaded.list()).toEqual([{ ...room, notify: true }])
    loaded.recordAttempt(room.id, 2000, '失败', { deferPersist: true })
    await loaded.flush()
    const persisted = { ...room, lastAttemptAt: 2000, refreshError: '失败' }
    expect(JSON.parse(fs.readFileSync(f.file, 'utf8'))).toEqual({ version: 1, rooms: [persisted] })
    expect(JSON.parse(fs.readFileSync(f.notifications, 'utf8'))).toEqual({ version: 1, roomIds: [room.id] })
    expect(f.create().list()).toEqual([{ ...persisted, notify: true }])
  })

  it('isolates corrupt notification preferences without discarding favorites', () => {
    const f = fixture(), room = f.store.save(source)
    fs.writeFileSync(f.notifications, '{broken')
    const loaded = f.create()
    expect(loaded.list()).toEqual([room])
    const backup = fs.readdirSync(path.dirname(f.file)).find(name => /^saved-room-notifications\.json\.corrupt-.*\.bak$/.test(name))
    expect(backup).toBeDefined()
    expect(fs.readFileSync(path.join(path.dirname(f.file), backup!), 'utf8')).toBe('{broken')
    loaded.setNotify({ id: room.id, notify: true })
    expect(f.create().list()).toEqual([{ ...room, notify: true }])
  })

  it.each([undefined, false])('reads a v0.4.1 room or an explicit false flag (%s) as disabled', notify => {
    const f = fixture(), room = { ...source, id: 'old-room', savedAt: 1000 }
    fs.mkdirSync(path.dirname(f.file))
    const original = JSON.stringify({ version: 1, rooms: [{ ...room, notify }] })
    fs.writeFileSync(f.file, original)
    expect(f.create().list()).toEqual([room])
    expect(fs.readFileSync(f.file, 'utf8')).toBe(original)
  })

  it('keeps the flag when saving the same room again', () => {
    const f = fixture(), room = f.store.save(source)
    f.store.setNotify({ id: room.id, notify: true })
    const updated = { ...room, label: '新名称', notify: true }
    expect(f.store.save({ ...source, label: updated.label })).toEqual(updated)
    expect(f.create().list()).toEqual([updated])
  })

  it('removes a saved room and returns false for a missing id', () => {
    const f = fixture(), room = f.store.save(source)
    expect(f.store.remove({ id: room.id })).toEqual({ removed: true })
    expect(f.store.remove({ id: room.id })).toEqual({ removed: false })
    expect(f.create().list()).toEqual([])
  })

  it('enforces 100 records while allowing an update at the limit', () => {
    let value: SavedRoomsStorage | undefined
    const f = fixture({ store: { load: () => value, save: next => { value = structuredClone(next) } } })
    for (let index = 1; index <= 100; index++) f.store.save({ ...source, input: String(index) })
    expect(f.store.list()).toHaveLength(100)
    expect(() => f.store.save({ ...source, input: '101' })).toThrow('最多收藏 100 个直播间')
    expect(f.store.save({ ...source, input: '1', label: '已更新' }).label).toBe('已更新')
    expect(value?.rooms).toHaveLength(100)
  })

  it('detaches returned rows and storage snapshots from its in-memory state', () => {
    const save = vi.fn((value: SavedRoomsStorage) => { value.rooms[0]!.label = 'changed by store' })
    const f = fixture({ store: { load: () => undefined, save } })
    const room = f.store.save(source)
    room.label = 'changed by caller'
    f.store.list()[0]!.input = '999'
    expect(f.store.list()[0]).toMatchObject(source)
  })

  it('preserves in-memory state after a failed save or removal', () => {
    const save = vi.fn()
    const f = fixture({ store: { load: () => undefined, save } })
    const room = f.store.save(source)
    save.mockImplementation(() => { throw new Error('disk failure') })
    expect(() => f.store.save({ ...source, label: 'changed' })).toThrow('直播间收藏保存失败')
    expect(() => f.store.remove({ id: room.id })).toThrow('直播间收藏保存失败')
    expect(f.store.list()).toEqual([room])
  })

  it('restores the notification preference if removing the favorite fails on disk', () => {
    const f = fixture(), room = f.store.save(source)
    f.store.setNotify({ id: room.id, notify: true })
    const rename = fs.renameSync.bind(fs)
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (to === f.file) throw new Error('disk failure')
      rename(from, to)
    })
    expect(() => f.store.remove({ id: room.id })).toThrow('直播间收藏保存失败')
    expect(f.store.list()).toEqual([{ ...room, notify: true }])
    expect(f.create().list()).toEqual(f.store.list())
  })

  it('retains a corrupt JSON file during recovery and recovers on the next explicit save', () => {
    const f = fixture()
    fs.mkdirSync(path.dirname(f.file))
    fs.writeFileSync(f.file, '{broken')
    const recovered = f.create()
    expect(recovered.list()).toEqual([])
    expect(fs.readFileSync(f.file, 'utf8')).toBe('{broken')
    const room = recovered.save(source)
    expect(f.create().list()).toEqual([room])
  })

  it.each([
    { version: 2, rooms: [] },
    { version: 1, customOrder: 'yes', rooms: [] },
    { version: 1, customOrder: null, rooms: [] },
    { version: 1, rooms: [{ ...source, id: 'id-1', savedAt: 0, platform: 'file' }] },
    { version: 1, rooms: [{ ...source, id: 'id-1', savedAt: 0, notify: 'true' }] },
    { version: 1, rooms: [{ ...source, id: 'id-1', savedAt: 0, notify: null }] },
    { version: 1, rooms: [{ ...source, id: 'id-1', savedAt: -1 }] },
    { version: 1, rooms: [{ ...source, id: 'id-1', savedAt: 0 }, { ...source, id: 'id-1', savedAt: 1 }] },
    { version: 1, rooms: [{ ...source, id: 'id-1', savedAt: 0 }, { ...source, id: 'id-2', savedAt: 1 }] },
  ])('recovers safely from invalid stored schema %#', raw => {
    const save = vi.fn(), f = fixture({ store: { load: () => raw, save } })
    expect(f.store.list()).toEqual([])
    expect(save).not.toHaveBeenCalled()
  })

  it('keeps the exact 0.6.1 room schema when persisting custom order in a sidecar', () => {
    const f = fixture()
    fs.mkdirSync(path.dirname(f.file), { recursive: true })
    const legacy: SavedRoomsStorage = {
      version: 1,
      rooms: [
        { ...source, id: 'oldest', input: '100', label: '最早', savedAt: 1000 },
        { ...source, id: 'newest', input: '200', label: '最新', savedAt: 3000 },
        { ...source, id: 'middle', input: '300', label: '中间', savedAt: 2000 },
      ],
    }
    fs.writeFileSync(f.file, JSON.stringify(legacy))
    const loaded = f.create()
    expect(loaded.list().map(room => room.id)).toEqual(['newest', 'middle', 'oldest'])

    const reordered = loaded.reorder({ ids: ['oldest', 'newest', 'middle'] })
    expect(reordered.map(room => room.id)).toEqual(['oldest', 'newest', 'middle'])
    expect(loaded.list().map(room => room.id)).toEqual(['oldest', 'newest', 'middle'])
    expect(f.create().list().map(room => room.id)).toEqual(['oldest', 'newest', 'middle'])
    expect(JSON.parse(fs.readFileSync(f.file, 'utf8'))).toStrictEqual(legacy)
    expect(JSON.parse(fs.readFileSync(f.orderFile, 'utf8'))).toStrictEqual({
      version: 1, customOrder: true, order: ['oldest', 'newest', 'middle'],
    })
    expect(fs.readdirSync(path.dirname(f.file)).sort()).toEqual(['saved-room-order.json', 'saved.json'])
  })

  it.each(['save', 'reorder'] as const)('migrates the test build inline custom order on the next %s', operation => {
    const f = fixture()
    const first = { ...source, id: 'oldest', savedAt: 1000 }
    const second = { ...source, id: 'newest', input: '200', savedAt: 3000 }
    const preview = { version: 1, customOrder: true, rooms: [first, second] }
    fs.mkdirSync(path.dirname(f.file))
    fs.writeFileSync(f.file, JSON.stringify(preview))

    const loaded = f.create()
    expect(loaded.list()).toStrictEqual([first, second])
    expect(fs.existsSync(f.orderFile)).toBe(false)
    expect(fs.readFileSync(f.file, 'utf8')).toBe(JSON.stringify(preview))

    const rooms = operation === 'save'
      ? [loaded.save({ ...source, label: '已改名' }), second]
      : loaded.reorder({ ids: [second.id, first.id] })
    expect(JSON.parse(fs.readFileSync(f.file, 'utf8'))).toStrictEqual({ version: 1, rooms })
    expect(JSON.parse(fs.readFileSync(f.orderFile, 'utf8'))).toStrictEqual({
      version: 1, customOrder: true, order: rooms.map(room => room.id),
    })
    expect(f.create().list()).toStrictEqual(rooms)
  })

  it('keeps rooms added by 0.6.1 and ignores rooms it removed', () => {
    const f = fixture()
    const first = f.store.save(source)
    const second = f.store.save({ ...source, input: '200' })
    const removed = f.store.save({ ...source, input: '300' })
    f.store.reorder({ ids: [first.id, removed.id, second.id] })

    const added = { ...source, id: 'added', input: '400', savedAt: 2000 }
    const newest = { ...source, id: 'newest', input: '500', savedAt: 3000 }
    fs.writeFileSync(f.file, JSON.stringify({ version: 1, rooms: [second, first, added, newest] }))

    expect(f.create().list()).toStrictEqual([newest, added, first, second])
  })

  it('keeps all favorites and falls back to savedAt order when the sidecar is corrupt', () => {
    const f = fixture()
    const first = f.store.save(source)
    const second = f.store.save({ ...source, input: '200' })
    f.store.reorder({ ids: [first.id, second.id] })
    fs.writeFileSync(f.orderFile, '{broken')

    const loaded = f.create()
    expect(loaded.list()).toStrictEqual([second, first])
    expect(fs.readFileSync(f.orderFile, 'utf8')).toBe('{broken')
    loaded.reorder({ ids: [first.id, second.id] })
    expect(f.create().list()).toStrictEqual([first, second])
  })

  it('prepends new rooms while preserving custom order for existing rooms, updates, removals and metadata attempts', () => {
    const f = fixture()
    const first = f.store.save({ ...source, input: '100', label: '一' })
    const second = f.store.save({ ...source, input: '200', label: '二' })
    const third = f.store.save({ ...source, input: '300', label: '三' })
    f.store.reorder({ ids: [first.id, third.id, second.id] })

    const fourth = f.store.save({ ...source, input: '400', label: '四' })
    const addedOrder = [fourth.id, first.id, third.id, second.id]
    expect(f.store.list().map(room => room.id)).toEqual(addedOrder)
    expect(f.create().list().map(room => room.id)).toEqual(addedOrder)
    expect(JSON.parse(fs.readFileSync(f.orderFile, 'utf8'))).toStrictEqual({ version: 1, customOrder: true, order: addedOrder })

    // Re-saving an existing room updates it in place without disturbing custom order.
    f.store.save({ ...source, input: '300', label: '三（已改名）' })
    expect(f.store.list().map(room => [room.id, room.label])).toEqual([
      [fourth.id, '四'],
      [first.id, '一'],
      [third.id, '三（已改名）'],
      [second.id, '二'],
    ])

    f.store.recordAttempt(first.id, 5000, {
      roomId: '100', url: 'https://www.douyu.com/100', nickname: '主播一', title: '标题',
      avatarUrl: null, coverUrl: null, status: 'live', lastStartedAt: null, startTimeSource: null, collectedAt: 5000,
    })
    expect(f.store.list().map(room => room.id)).toEqual([fourth.id, first.id, third.id, second.id])

    f.store.remove({ id: third.id })
    const remainingOrder = [fourth.id, first.id, second.id]
    const remaining = f.create().list()
    expect(remaining.map(room => room.id)).toEqual(remainingOrder)
    expect(remaining[1]).toStrictEqual({
      ...first, lastAttemptAt: 5000, refreshError: null,
      metadata: { roomId: '100', url: 'https://www.douyu.com/100', nickname: '主播一', title: '标题',
        avatarUrl: null, coverUrl: null, status: 'live', lastStartedAt: null, startTimeSource: null, collectedAt: 5000 },
    })
    expect(JSON.parse(fs.readFileSync(f.file, 'utf8'))).toStrictEqual({ version: 1, rooms: remaining })
    expect(JSON.parse(fs.readFileSync(f.orderFile, 'utf8'))).toStrictEqual({ version: 1, customOrder: true, order: remainingOrder })
  })

  it('resets custom order after removing the last room', () => {
    let now = 1000
    const f = fixture({ now: () => now-- })
    const old = f.store.save(source)
    f.store.reorder({ ids: [old.id] })
    f.store.remove({ id: old.id })
    expect(JSON.parse(fs.readFileSync(f.orderFile, 'utf8'))).toStrictEqual({ version: 1, customOrder: true, order: [] })
    const loaded = f.create()
    const first = loaded.save(source)
    const second = loaded.save({ ...source, input: '200' })
    expect(f.create().list()).toStrictEqual([first, second])
  })

  it('preserves in-memory order and customOrder flag when reorder persistence fails and detaches returned rows', () => {
    const saveOrder = vi.fn()
    const f = fixture({ orderStore: { load: () => undefined, save: saveOrder } })
    const first = f.store.save({ ...source, input: '100', label: '一' })
    const second = f.store.save({ ...source, input: '200', label: '二' })
    const reordered = f.store.reorder({ ids: [first.id, second.id] })
    reordered[0]!.label = 'mutated by caller'
    expect(f.store.list().map(room => [room.id, room.label])).toEqual([[first.id, '一'], [second.id, '二']])

    saveOrder.mockImplementationOnce(() => { throw new Error('disk full') })
    expect(() => f.store.reorder({ ids: [second.id, first.id] })).toThrow('直播间收藏保存失败')
    expect(f.store.list().map(room => room.id)).toEqual([first.id, second.id])
  })

  it('ignores a staged ID when adding a room fails to write the main file', () => {
    let value: SavedRoomsStorage | undefined
    const save = vi.fn((next: SavedRoomsStorage) => { value = next })
    let order: unknown
    const f = fixture({ store: { load: () => value, save }, orderStore: { load: () => order, save: next => { order = next } } })
    const first = f.store.save(source)
    const second = f.store.save({ ...source, input: '200' })
    f.store.reorder({ ids: [first.id, second.id] })

    save.mockImplementationOnce(() => { throw new Error('disk full') })
    expect(() => f.store.save({ ...source, input: '300' })).toThrow('直播间收藏保存失败')
    expect(f.store.list()).toStrictEqual([first, second])
    expect(f.create().list()).toStrictEqual([first, second])
  })

  it('accepts an empty reorder on an empty store without overwriting a corrupt file', () => {
    const f = fixture()
    fs.mkdirSync(path.dirname(f.file), { recursive: true })
    fs.writeFileSync(f.file, '{broken')
    const recovered = f.create()
    expect(recovered.reorder({ ids: [] })).toEqual([])
    expect(fs.readFileSync(f.file, 'utf8')).toBe('{broken')
  })

  it('rejects malformed, partial, duplicate, unknown, sparse, accessor and proxy reorder arguments', () => {
    const f = fixture()
    const first = f.store.save({ ...source, input: '100', label: '一' })
    const second = f.store.save({ ...source, input: '200', label: '二' })
    const sparse = new Array<string>(2)
    sparse[0] = first.id
    const withExtraProp = Object.assign([first.id, second.id], { extra: true })
    const getterPayload: Record<string, unknown> = {}
    const payloadGetter = vi.fn(() => [first.id, second.id])
    Object.defineProperty(getterPayload, 'ids', { enumerable: true, get: payloadGetter })
    const getterIds = [first.id, second.id]
    const elementGetter = vi.fn(() => second.id)
    Object.defineProperty(getterIds, '1', { enumerable: true, get: elementGetter })
    const revokedIds = Proxy.revocable([first.id, second.id], {})
    revokedIds.revoke()

    const invalidInputs: unknown[] = [
      undefined,
      null,
      [],
      {},
      { ids: first.id },
      { ids: null },
      { ids: [first.id, second.id], extra: true },
      { ids: [] },
      { ids: [first.id] },
      { ids: [first.id, first.id] },
      { ids: [first.id, 'unknown-id'] },
      { ids: [first.id, second.id, 'extra-id'] },
      { ids: ['', second.id] },
      { ids: [' ', second.id] },
      { ids: ['bad\nid', second.id] },
      { ids: ['a'.repeat(161), second.id] },
      { ids: [123, second.id] },
      { ids: sparse },
      { ids: withExtraProp },
      getterPayload,
      { ids: getterIds },
      new Proxy({ ids: [first.id, second.id] }, {}),
      { ids: new Proxy([first.id, second.id], {}) },
      { ids: revokedIds.proxy },
    ]
    for (const invalid of invalidInputs) {
      expect(() => f.store.reorder(invalid)).toThrow('收藏信息无效')
    }
    expect(payloadGetter).not.toHaveBeenCalled()
    expect(elementGetter).not.toHaveBeenCalled()
    expect(f.store.list().map(room => room.id)).toEqual([second.id, first.id])
  })

  it('deduplicates same-timestamp aliases deterministically regardless of custom order', () => {
    const metadata: SavedRoomMetadata = {
      roomId: '6979222', url: 'https://www.douyu.com/6979222', nickname: '主播', title: '标题',
      avatarUrl: null, coverUrl: null, status: 'offline', lastStartedAt: null, startTimeSource: null, collectedAt: 2000,
    }
    const run = (flip: boolean) => {
      const f = fixture({ now: () => 1000 })
      const first = f.store.save({ ...source, input: '6657', label: '短号' })
      const second = f.store.save({ ...source, input: '6979222', label: '真实房号' })
      if (flip) f.store.reorder({ ids: [second.id, first.id] })
      f.store.recordAttempt(first.id, 2000, metadata)
      return f.store.list()
    }
    expect(run(true)).toEqual(run(false))
  })
})

describe('saved room validation', () => {
  it.each([null, [], {}, { id: 'id-1' }, { id: 'id-1', notify: 'true' }, { id: '', notify: true },
    { id: 'id\n', notify: true }, { id: 'x'.repeat(161), notify: true }, { id: 'missing', notify: true },
    { id: 'id-1', notify: true, extra: false },
  ])('rejects invalid notification arguments %# without mutating the room', input => {
    const f = fixture(), room = f.store.save(source)
    expect(() => f.store.setNotify(input)).toThrow(expect.objectContaining({ code: 'invalid-arguments' }))
    expect(f.create().list()).toEqual([room])
  })

  it('validates an explicitly selected Douyin room without changing the default Douyu interpretation', () => {
    const f = fixture()
    const douyin = f.store.save({ ...source, input: '6657', platform: 'douyin' })
    const douyu = f.store.save(source)
    expect(douyin).toMatchObject({ input: '6657', platform: 'douyin' })
    expect(douyu).toMatchObject({ input: '6657', platform: 'douyu' })
    expect(f.create().list()).toHaveLength(2)
    expect(f.store.save({ ...source, input: '抖音:6657', platform: 'douyin' })).toMatchObject({ id: douyin.id, input: '6657', platform: 'douyin' })
    expect(f.store.list()).toHaveLength(2)
  })
  it.each([
    ['youtube', 'We5j4c4AcDg'],
    ['youtube', 'https://www.youtube.com/watch?v=abc'],
    ['twitch', 'https://www.twitch.tv/eslcs'],
    ['douyu', 'https://www.douyu.com/6657'],
    ['bilibili', 'https://live.bilibili.com/1234'],
    ['huya', 'https://www.huya.com/6657'],
    ['douyin', 'https://live.douyin.com/6657'],
    ['douyin', 'https://v.douyin.com/TestShare/'],
    ['douyin', 'https://v.douyin.com/NKM8SvW_MGA/'],
    ['direct', 'https://cdn.example.com/live.m3u8'],
  ])('accepts the reusable %s source', (platform, input) => {
    const f = fixture()
    expect(f.store.save({ ...source, platform, input })).toMatchObject({ ...source, platform, input })
  })

  it('keeps the original input and accepts the exact character limits', () => {
    const f = fixture(), prefix = 'https://www.youtube.com/watch?v='
    const input = prefix + 'a'.repeat(500 - prefix.length)
    expect(f.store.save({ ...source, input, platform: 'youtube', label: '字'.repeat(100) })).toMatchObject({ input, label: '字'.repeat(100) })
    expect(f.store.save({ ...source, input: ' 6657 ' }).input).toBe(' 6657 ')
  })

  it.each([
    { role: 'other' }, { role: null }, { platform: 'file' }, { platform: 'test' }, { platform: 'unknown' },
    { input: '' }, { input: ' ' }, { input: '1'.repeat(501) }, { input: '6657\n' }, { input: '6657\x7f' },
    { input: '6657\x85' }, { input: 'file:///C:/video.mp4' }, { input: 'C:\\video.mp4' }, { input: 'C:/video.mp4' },
    { input: '\\\\server\\video.mp4' }, { input: '/test-sources/stream.m3u8', platform: 'direct' },
    { input: './video.mp4', platform: 'direct' }, { input: '../video.mp4', platform: 'direct' },
    { input: '~/video.mp4', platform: 'direct' }, { input: 'blob:https://app.test/id' }, { input: 'data:video/mp4,abc' },
    { input: 'https://www.twitch.tv/eslcs', platform: 'douyu' }, { input: 'not-a-room' },
    { label: '' }, { label: '字'.repeat(101) }, { label: 'bad\rlabel' }, { id: 'renderer-id' }, { savedAt: 0 },
  ])('rejects invalid source data %# before writing', patch => {
    const f = fixture()
    expect(() => f.store.save({ ...source, ...patch })).toThrow('收藏信息无效')
    expect(f.store.list()).toEqual([])
    expect(fs.existsSync(f.file)).toBe(false)
  })

  it('rejects accessors without executing them', () => {
    const f = fixture(), getter = vi.fn(() => '6657')
    const input = { ...source }
    Object.defineProperty(input, 'input', { enumerable: true, get: getter })
    expect(() => f.store.save(input)).toThrow('收藏信息无效')
    expect(getter).not.toHaveBeenCalled()
  })

  it.each([null, [], {}, { id: '' }, { id: 'a'.repeat(161) }, { id: 'id\n' }, { id: 'id', extra: true }])(
    'rejects invalid removal parameters %#', input => {
      expect(() => fixture().store.remove(input)).toThrow('收藏信息无效')
    },
  )

  it('allows valid RTMP/RTMPS direct favorites, rejects explicit headers on save, and strips legacy RTMP headers on disk load', () => {
    const f = fixture()
    const saved = f.store.save({
      role: 'official',
      platform: 'direct',
      input: 'rtmps://live.example.com/app/stream-key',
      label: 'RTMP 收藏',
    })
    expect(saved).toMatchObject({ platform: 'direct', input: 'rtmps://live.example.com/app/stream-key', label: 'RTMP 收藏' })
    expect(saved.headers).toBeUndefined()

    expect(() => f.store.save({
      role: 'official',
      platform: 'direct',
      input: 'rtmp://live.example.com/app/with-headers',
      label: '带头 RTMP',
      headers: { Referer: 'https://example.com/' },
    })).toThrow('收藏信息无效')
    expect(() => f.store.save({
      role: 'official',
      platform: 'direct',
      input: 'rtmp://live.example.com/app/empty-headers',
      label: '空头 RTMP',
      headers: {},
    })).toThrow('收藏信息无效')

    // Legacy on-disk RTMP room carrying HTTP headers strips headers while preserving the room and sibling rooms.
    const legacyFile = fixture()
    fs.mkdirSync(path.dirname(legacyFile.file), { recursive: true })
    fs.writeFileSync(legacyFile.file, JSON.stringify({
      version: 1,
      rooms: [
        {
          id: 'rtmp-legacy',
          role: 'official',
          platform: 'direct',
          input: 'rtmp://legacy.example.com/live/key',
          label: '旧版 RTMP',
          headers: { Referer: 'https://legacy.example.com/' },
          savedAt: 2000,
        },
        {
          id: 'http-direct',
          role: 'official',
          platform: 'direct',
          input: 'https://cdn.example.com/live.flv',
          label: 'HTTP 直链',
          headers: { Referer: 'https://cdn.example.com/' },
          savedAt: 1000,
        },
      ],
    }))
    const loaded = legacyFile.create().list()
    expect(loaded).toHaveLength(2)
    expect(loaded.find(room => room.id === 'rtmp-legacy')?.headers).toBeUndefined()
    expect(loaded.find(room => room.id === 'http-direct')?.headers).toEqual({ Referer: 'https://cdn.example.com/' })
  })
})

describe('batch following import (saveMany)', () => {
  it('deduplicates per role and canonical alias, allows cross-role imports, and preserves input and custom order across restarts', () => {
    let time = 5000
    const f = fixture({ now: () => time })
    const existing = f.store.save({ role: 'official', platform: 'douyu', input: '6657', label: '老收藏' })
    f.store.recordAttempt(existing.id, 5001, {
      roomId: '6979222', url: 'https://www.douyu.com/6979222', nickname: '主播', title: '标题',
      avatarUrl: null, coverUrl: null, status: 'offline', lastStartedAt: null, startTimeSource: null, collectedAt: 5001,
    })
    const second = f.store.save({ role: 'official', platform: 'bilibili', input: 'https://live.bilibili.com/100', label: 'B站老收藏' })
    f.store.reorder({ ids: [existing.id, second.id] })

    time = 6000
    const res = f.store.saveMany({
      role: 'official',
      notify: true,
      items: [
        { platform: 'douyu', input: 'https://www.douyu.com/6979222', label: '别名重复' },
        { platform: 'huya', input: 'https://www.huya.com/9901', label: '虎牙甲' },
        { platform: 'huya', input: 'https://www.huya.com/9901', label: '批内重复' },
        { platform: 'twitch', input: 'https://www.twitch.tv/ESL_CS', label: 'ESL' },
        { platform: 'youtube', input: 'https://www.youtube.com/channel/UC1234567890123456789012/live', label: 'YT频道' },
        { platform: 'douyin', input: 'https://live.douyin.com/778899?bad=1', label: '带查询串无效' },
        { platform: 'direct' as never, input: 'https://cdn.example.com/a.m3u8', label: '禁止直链' },
      ],
    })
    expect(res).toEqual({ addedCount: 3, skippedExistingCount: 2, skippedLimitCount: 0, invalidCount: 2 })
    expect(res.addedCount + res.skippedExistingCount + res.skippedLimitCount + res.invalidCount).toBe(7)

    const listed = f.store.list()
    expect(listed.map(r => r.label)).toEqual(['虎牙甲', 'ESL', 'YT频道', '老收藏', 'B站老收藏'])
    // Existing room keeps its original label and notify flag; newly added batch shares single savedAt and notify=true.
    expect(listed[0]).toMatchObject({ savedAt: 6000, notify: true, input: 'https://www.huya.com/9901' })
    expect(listed[1]).toMatchObject({ savedAt: 6000, notify: true, input: 'https://www.twitch.tv/esl_cs' })
    expect(listed[2]).toMatchObject({ savedAt: 6000, notify: true, input: 'https://www.youtube.com/channel/UC1234567890123456789012/live' })
    expect(listed[3]).toMatchObject({ id: existing.id, label: '老收藏' })
    expect(listed[3]!.notify).toBeUndefined()

    // Restart preserves exact prepended batch order + prior custom order + notifications.
    expect(f.create().list().map(r => [r.label, r.notify ?? false])).toEqual([
      ['虎牙甲', true], ['ESL', true], ['YT频道', true], ['老收藏', false], ['B站老收藏', false],
    ])

    // Cross-role import for the same Douyu room is allowed independently.
    const crossRole = f.store.saveMany({
      role: 'commentary',
      notify: false,
      items: [{ platform: 'douyu', input: 'https://www.douyu.com/6979222', label: '解说版' }],
    })
    expect(crossRole).toEqual({ addedCount: 1, skippedExistingCount: 0, skippedLimitCount: 0, invalidCount: 0 })
  })

  it('validates and deduplicates before enforcing the 100-room cap, skips disk writes on zero additions, and rolls back on failure', () => {
    let persisted: SavedRoomsStorage | undefined
    const save = vi.fn((next: SavedRoomsStorage) => { persisted = structuredClone(next) })
    const f = fixture({ store: { load: () => structuredClone(persisted), save } })
    for (let i = 1; i <= 99; i++) {
      f.store.save({ role: 'official', platform: 'douyu', input: String(i), label: `房间${i}` })
    }
    save.mockClear()

    // 1 existing + 1 invalid + 2 new valid -> only 1 slot left -> 1 added, 1 limit skipped, 1 existing, 1 invalid.
    const res = f.store.saveMany({
      role: 'official',
      items: [
        { platform: 'douyu', input: 'https://www.douyu.com/1', label: '已存在' },
        { platform: 'douyu', input: 'https://user@www.douyu.com/200', label: '含凭据无效' },
        { platform: 'douyu', input: 'https://www.douyu.com/100', label: '第100个' },
        { platform: 'douyu', input: 'https://www.douyu.com/101', label: '超上限' },
      ],
    })
    expect(res).toEqual({ addedCount: 1, skippedExistingCount: 1, skippedLimitCount: 1, invalidCount: 1 })
    expect(save).toHaveBeenCalledTimes(1)
    expect(f.store.list()).toHaveLength(100)

    // Zero new additions must perform ZERO disk writes.
    save.mockClear()
    const noOp = f.store.saveMany({
      role: 'official',
      items: [
        { platform: 'douyu', input: 'https://www.douyu.com/100', label: '重复' },
        { platform: 'douyu', input: 'https://www.douyu.com/102', label: '超上限' },
      ],
    })
    expect(noOp).toEqual({ addedCount: 0, skippedExistingCount: 1, skippedLimitCount: 1, invalidCount: 0 })
    expect(save).not.toHaveBeenCalled()

    // Storage failure rolls back cleanly.
    const f2 = fixture({ store: { load: () => undefined, save: () => { throw new Error('disk full') } } })
    expect(() => f2.store.saveMany({
      role: 'official',
      items: [{ platform: 'bilibili', input: 'https://live.bilibili.com/55', label: '失败回滚' }],
    })).toThrow('直播间收藏保存失败')
    expect(f2.store.list()).toEqual([])

    // Rejects malformed top-level envelopes, sparse arrays, and accessors.
    const sparse = new Array(2)
    sparse[0] = { platform: 'douyu', input: 'https://www.douyu.com/1', label: 'a' }
    const getterItems = [{ platform: 'douyu', input: 'https://www.douyu.com/1', label: 'a' }]
    const getterSpy = vi.fn(() => ({ platform: 'douyu', input: 'https://www.douyu.com/2', label: 'b' }))
    Object.defineProperty(getterItems, '1', { enumerable: true, get: getterSpy })
    for (const bad of [null, {}, { role: 'official', items: [] }, { role: 'official', items: sparse }, { role: 'official', items: getterItems }]) {
      expect(() => f2.store.saveMany(bad)).toThrow('收藏信息无效')
    }
    expect(getterSpy).not.toHaveBeenCalled()
  })

  it('keeps distinct query-parameterized plugin URLs separate across save, metadata refresh, and disk reload (B8)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fy1-saved-query-'))
    try {
      const store1 = new SavedRoomsStore(dir, { isPluginPlatform: p => p === 'mocktv' })
      const room1 = store1.save({
        role: 'official',
        platform: 'mocktv',
        input: 'https://mock.example/live?id=1',
        label: '房间 1',
      })
      const room2 = store1.save({
        role: 'official',
        platform: 'mocktv',
        input: 'https://mock.example/live?id=2',
        label: '房间 2',
      })
      expect(room1.id).not.toBe(room2.id)
      expect(store1.list()).toHaveLength(2)

      // Metadata refresh with query-preserving or query-dropping metadata URL must NEVER merge/delete either room.
      const now = Date.now()
      store1.recordAttempt(room1.id, now, {
        roomId: '1',
        url: 'https://mock.example/live',
        nickname: '主播1',
        title: '标题1',
        avatarUrl: null,
        coverUrl: null,
        status: 'live',
        lastStartedAt: null,
        collectedAt: now,
        startTimeSource: null,
      })
      store1.recordAttempt(room2.id, now + 1, {
        roomId: '2',
        url: 'https://mock.example/live',
        nickname: '主播2',
        title: '标题2',
        avatarUrl: null,
        coverUrl: null,
        status: 'live',
        lastStartedAt: null,
        collectedAt: now + 1,
        startTimeSource: null,
      })
      expect(store1.list()).toHaveLength(2)

      const reloaded = new SavedRoomsStore(dir, { isPluginPlatform: p => p === 'mocktv' })
      const rooms = reloaded.list()
      expect(rooms).toHaveLength(2)
      expect(rooms.map(r => r.input).sort()).toEqual([
        'https://mock.example/live?id=1',
        'https://mock.example/live?id=2',
      ])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('keeps distinct rooms intact when metadata drops only part of query parameters (R2-8)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fy1-saved-partial-query-'))
    try {
      const store = new SavedRoomsStore(dir, { isPluginPlatform: p => p === 'mocktv' })
      const r1 = store.save({
        role: 'official',
        platform: 'mocktv',
        input: 'https://mock.example/live?id=1&lang=zh',
        label: '房间 1',
      })
      const r2 = store.save({
        role: 'official',
        platform: 'mocktv',
        input: 'https://mock.example/live?id=2&lang=zh',
        label: '房间 2',
      })
      const now = Date.now()
      store.recordAttempt(r1.id, now, {
        roomId: '1',
        url: 'https://mock.example/live?lang=zh',
        nickname: '主播1',
        title: '标题1',
        avatarUrl: null,
        coverUrl: null,
        status: 'live',
        lastStartedAt: null,
        collectedAt: now,
        startTimeSource: null,
      })
      store.recordAttempt(r2.id, now + 1, {
        roomId: '2',
        url: 'https://mock.example/live?lang=zh',
        nickname: '主播2',
        title: '标题2',
        avatarUrl: null,
        coverUrl: null,
        status: 'live',
        lastStartedAt: null,
        collectedAt: now + 1,
        startTimeSource: null,
      })
      expect(store.list()).toHaveLength(2)
      const reloaded = new SavedRoomsStore(dir, { isPluginPlatform: p => p === 'mocktv' })
      expect(reloaded.list()).toHaveLength(2)
      expect(reloaded.list().map(r => r.input).sort()).toEqual([
        'https://mock.example/live?id=1&lang=zh',
        'https://mock.example/live?id=2&lang=zh',
      ])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
