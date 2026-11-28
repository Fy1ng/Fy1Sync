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
  return { root, file: path.join(root, 'rooms', 'saved.json'), create, store: create() }
}

afterEach(() => {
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

  it.each(['save', 'remove'] as const)('preserves a synchronous %s while a polling snapshot is being written', async action => {
    const f = fixture()
    const room = f.store.save(source)
    let release!: () => void
    const paused = new Promise<void>(resolve => { release = resolve })
    let markWriting!: () => void
    const writing = new Promise<void>(resolve => { markWriting = resolve })
    const open = fs.promises.open
    const openSpy = vi.spyOn(fs.promises, 'open').mockImplementationOnce(async (...args) => {
      const handle = await open(...args)
      const close = handle.close.bind(handle)
      handle.close = async () => {
        await close()
        markWriting()
        await paused
      }
      return handle
    })
    const pending = f.store.recordAttemptAsync(room.id, 2000, '本次请求失败')
    const queued = f.store.recordAttemptAsync(room.id, 3000, '再次更新失败')
    try {
      await writing
      if (action === 'save') f.store.save({ ...source, label: '新收藏', input: '1234' })
      else expect(f.store.remove({ id: room.id })).toEqual({ removed: true })
    } finally {
      release()
      await Promise.all([pending, queued])
      openSpy.mockRestore()
    }
    const reloaded = f.create().list()
    expect(reloaded).toEqual(f.store.list())
    if (action === 'save') {
      expect(reloaded).toMatchObject([{ input: '1234', label: '新收藏' }, { id: room.id, lastAttemptAt: 3000 }])
    } else expect(reloaded).toEqual([])
    expect(fs.readdirSync(path.dirname(f.file))).toEqual(['saved.json'])
  })

  it('deduplicates canonical links before collection and aliases after authoritative resolution', () => {
    const f = fixture()
    const first = f.store.save(source)
    expect(f.store.save({ ...source, input: 'https://www.douyu.com/6657?from=test' }).id).toBe(first.id)
    const canonical = f.store.save({ ...source, input: '6979222' })
    expect(f.store.list()).toHaveLength(2)
    f.store.recordAttempt(first.id, 2000, { roomId: '6979222', url: 'https://www.douyu.com/6979222', nickname: '主播', title: '标题',
      avatarUrl: null, coverUrl: null, status: 'offline', lastStartedAt: null, startTimeSource: null, collectedAt: 2000 })
    expect(f.store.list()).toHaveLength(1)
    expect(f.store.list()[0]!.id).not.toBe(canonical.id)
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
    expect(FEATURE_METHODS).toEqual(expect.arrayContaining(['listSavedRooms', 'saveRoom', 'removeSavedRoom']))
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
    { version: 1, rooms: [{ ...source, id: 'id-1', savedAt: 0, platform: 'file' }] },
    { version: 1, rooms: [{ ...source, id: 'id-1', savedAt: -1 }] },
    { version: 1, rooms: [{ ...source, id: 'id-1', savedAt: 0 }, { ...source, id: 'id-1', savedAt: 1 }] },
    { version: 1, rooms: [{ ...source, id: 'id-1', savedAt: 0 }, { ...source, id: 'id-2', savedAt: 1 }] },
  ])('recovers safely from invalid stored schema %#', raw => {
    const save = vi.fn(), f = fixture({ store: { load: () => raw, save } })
    expect(f.store.list()).toEqual([])
    expect(save).not.toHaveBeenCalled()
  })


})

describe('saved room validation', () => {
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
})
