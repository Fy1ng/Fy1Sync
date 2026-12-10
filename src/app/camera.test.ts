import { describe, expect, it } from 'vitest'
import { CAMERA_STORAGE_KEY, CameraStore, cameraRoomKey, cameraLegacyKeys, DEFAULT_CAMERA_WINDOW, normalizeCrop, normalizeWindow } from './camera'
import { clampWindow } from '../ui/CameraOverlay'

function memory(seed?: string) {
  const map = new Map<string, string>(seed ? [[CAMERA_STORAGE_KEY, seed]] : [])
  return { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v), map }
}
const crop = { x: 0.05, y: 0.55, w: 0.2, h: 0.2 }

describe('camera configuration', () => {
  it('uses stable public room identities across inputs, session ids and title changes', () => {
    expect(cameraRoomKey({ platform: 'douyin', input: 'https://live.douyin.com/123', sourceRoom: '900001', danmakuRoom: 'douyin:123' }))
      .toBe(cameraRoomKey({ platform: 'douyin', input: '123', sourceRoom: '900002', danmakuRoom: 'douyin:123', label: '新标题' }))
    expect(cameraRoomKey({ platform: 'bilibili', input: 'https://live.bilibili.com/100?from=share' })).toBe('bilibili:100')
    expect(cameraRoomKey({ platform: 'huya', sourceRoom: '100', input: 'https://www.huya.com/alias' })).toBe('huya:100')
    expect(cameraRoomKey({ platform: 'twitch', input: 'https://www.twitch.tv/ESLCS', label: '第一场' }))
      .toBe(cameraRoomKey({ platform: 'twitch', input: 'https://twitch.tv/eslcs?ref=test', label: '第二场' }))
    const channel = 'UC1234567890123456789012'
    expect(cameraRoomKey({ platform: 'youtube', input: 'https://youtu.be/12345678901', sourceRoom: channel }))
      .toBe(cameraRoomKey({ platform: 'youtube', input: 'https://youtu.be/abcdefghijk', sourceRoom: channel }))
  })

  it.each([
    { platform: 'douyin', input: 'https://live.douyin.com/123', sourceRoom: '900001', danmakuRoom: 'douyin:123' },
    { platform: 'bilibili', input: 'https://live.bilibili.com/1?from=share', sourceRoom: '100' },
    { platform: 'huya', input: 'https://www.huya.com/alias', sourceRoom: '100' },
    { platform: 'twitch', input: 'https://www.twitch.tv/ESLCS' },
    { platform: 'youtube', input: 'https://www.youtube.com/@PGL/live' },
  ])('restores an existing input binding and remembers removal for $platform', source => {
    const storage = memory(), store = new CameraStore(storage)
    const legacy = `${source.platform}:${source.input}`
    const canonical = cameraRoomKey(source)!
    const config = { crop, window: { ...DEFAULT_CAMERA_WINDOW, x: 0.42, y: 0.31 }, enabled: true, updatedAt: 1 }
    store.set(legacy, config)
    expect(store.getCompatible(canonical, cameraLegacyKeys(source))).toEqual(config)
    expect(new CameraStore(storage).get(canonical)).toEqual(config)
    store.remove(canonical)
    expect(new CameraStore(storage).getCompatible(canonical, cameraLegacyKeys(source))).toBeNull()
  })

  it('keys a room by platform and danmaku room, else by input', () => {
    expect(cameraRoomKey({ platform: 'douyu', danmakuRoom: '6979222', label: '斗鱼 6979222' })).toBe('douyu:6979222')
    expect(cameraRoomKey({ platform: 'direct', input: '/test-sources/commentary.mp4', label: '测试' })).toBe('direct:/test-sources/commentary.mp4')
    expect(cameraRoomKey(null)).toBeNull()
    expect(cameraRoomKey({ label: '  ' })).toBeNull()
  })

  it('persists per room and survives a reload', () => {
    const storage = memory()
    const store = new CameraStore(storage)
    store.set('douyu:1', { crop, window: DEFAULT_CAMERA_WINDOW, enabled: true, updatedAt: 1 })
    const reloaded = new CameraStore(storage)
    expect(reloaded.get('douyu:1')?.crop).toEqual(crop)
    expect(reloaded.get('douyu:2')).toBeNull()
    reloaded.remove('douyu:1')
    expect(new CameraStore(storage).get('douyu:1')).toBeNull()
  })

  it('drops corrupt entries and survives corrupt storage', () => {
    const bad = memory(JSON.stringify({ 'a': { crop: { x: 'no' } }, 'b': { crop, window: { width: 99 } } }))
    const store = new CameraStore(bad)
    expect(store.get('a')).toBeNull()
    expect(store.get('b')?.window.width).toBe(0.6)
    expect(new CameraStore(memory('{not json')).get('b')).toBeNull()
  })

  it('bounds the number of rooms, dropping the oldest', () => {
    const store = new CameraStore(memory())
    for (let n = 0; n < 205; n += 1) store.set(`r${n}`, { crop, window: DEFAULT_CAMERA_WINDOW, enabled: true, updatedAt: n })
    expect(store.get('r0')).toBeNull()
    expect(store.get('r204')).not.toBeNull()
  })

  it('normalizes crops and windows', () => {
    const edge = normalizeCrop({ x: 0.9, y: 0.9, w: 0.5, h: 0.5 })!
    expect(edge.w).toBeCloseTo(0.1, 9)
    expect(edge.h).toBeCloseTo(0.1, 9)
    expect(normalizeCrop({ x: 0, y: 0, w: 0.001, h: 0.5 })).toBeNull()
    expect(normalizeWindow({ radius: -3, border: 100 })).toMatchObject({ radius: 0, border: 8 })
  })

  it('keeps the window fully on the stage and defaults to bottom-left above safe bottom inset', () => {
    const stage = { width: 1000, height: 562 }
    const defaultPlaced = clampWindow(DEFAULT_CAMERA_WINDOW, stage, 16 / 9, { top: 56, bottom: 92 })
    expect(defaultPlaced.x).toBeCloseTo(0.02, 3)
    const defaultHeightPx = (defaultPlaced.width * stage.width) / (16 / 9)
    expect(defaultPlaced.y * stage.height + defaultHeightPx).toBeCloseTo(stage.height - 92, 1)

    const moved = clampWindow({ ...DEFAULT_CAMERA_WINDOW, x: 0.95, y: 0.95, width: 0.3 }, stage, 16 / 9)
    expect(moved.x + moved.width).toBeLessThanOrEqual(1)
    expect(moved.y + (moved.width * stage.width / (16 / 9)) / stage.height).toBeLessThanOrEqual(1.0001)
    // A very tall crop is shrunk to fit rather than spilling off the bottom.
    const tall = clampWindow({ ...DEFAULT_CAMERA_WINDOW, width: 0.6 }, stage, 0.3)
    expect((tall.width * stage.width / 0.3) / stage.height).toBeLessThanOrEqual(0.9501)
  })
})


it('never persists RTMP keys in camera storage, scrubs legacy RTMP entries, and isolates ephemeral RTMP mounts in memory', () => {
  expect(cameraRoomKey({ platform: 'direct', input: 'rtmp://pull.example.com/live/SECRET_KEY', label: '推流' })).toBeNull()
  expect(cameraRoomKey({ platform: 'direct', input: 'rtmps://pull.example.com/live/SECRET_KEY', danmakuRoom: 'douyu:6979222' }))
    .toBe('direct:douyu:6979222')
  expect(cameraLegacyKeys({ platform: 'direct', input: 'rtmp://pull.example.com/live/SECRET_KEY' })).toEqual([])

  // Pre-existing legacy RTMP key in localStorage is scrubbed on CameraStore load while valid entries stay intact.
  const seeded = memory(JSON.stringify({
    'douyu:1': { crop, window: DEFAULT_CAMERA_WINDOW, enabled: true, updatedAt: 1 },
    'direct:rtmp://pull.example.com/live/OLD_SECRET': { crop, window: DEFAULT_CAMERA_WINDOW, enabled: true, updatedAt: 2 },
  }))
  const store = new CameraStore(seeded)
  expect(store.get('douyu:1')?.crop).toEqual(crop)
  expect(store.get('direct:rtmp://pull.example.com/live/OLD_SECRET')).toBeNull()
  expect(seeded.getItem(CAMERA_STORAGE_KEY)).not.toContain('OLD_SECRET')
  expect(seeded.getItem(CAMERA_STORAGE_KEY)).not.toContain('rtmp://')

  // Direct set() with raw RTMP key is refused and never written to storage.
  store.set('direct:rtmps://pull.example.com/live/NEW_SECRET', { crop, window: DEFAULT_CAMERA_WINDOW, enabled: true, updatedAt: 3 })
  expect(seeded.getItem(CAMERA_STORAGE_KEY)).not.toContain('NEW_SECRET')

  // Ephemeral RTMP session key lives strictly in memory, preserves tombstones, and stays bounded at 32 entries.
  const ephemKey = 'direct:rtmp-session:1:4'
  store.set(ephemKey, { crop, window: DEFAULT_CAMERA_WINDOW, enabled: true, updatedAt: 10 })
  expect(store.getCompatible(ephemKey, ['douyu:1'])?.crop).toEqual(crop)
  expect(seeded.getItem(CAMERA_STORAGE_KEY)).not.toContain('rtmp-session')
  expect(store.remove(ephemKey)).toBe(true)
  expect(store.getCompatible(ephemKey, ['douyu:1'])).toBeNull()

  for (let i = 0; i < 40; i++) {
    store.set(`direct:rtmp-session:1:${100 + i}`, { crop, window: DEFAULT_CAMERA_WINDOW, enabled: true, updatedAt: 100 + i })
  }
  expect(store.get('direct:rtmp-session:1:100')).toBeNull()
  expect(store.get('direct:rtmp-session:1:139')?.crop).toEqual(crop)
  expect(seeded.getItem(CAMERA_STORAGE_KEY)).not.toContain('rtmp-session')
})

it('remembers canonical deletion across alias/canonical inputs and store reload', () => {
  const storage = memory()
  const store = new CameraStore(storage)
  const config = { crop, window: DEFAULT_CAMERA_WINDOW, enabled: true, updatedAt: 1 }
  store.set('douyu:6657', config)
  expect(store.getCompatible('douyu:6979222', ['douyu:6657'])).toEqual(config)
  // The next source input is the real ID, so its current alias list is empty.
  store.remove('douyu:6979222')
  expect(store.getCompatible('douyu:6979222', [])).toBeNull()
  const reloaded = new CameraStore(storage)
  expect(reloaded.getCompatible('douyu:6979222', ['douyu:6657'])).toBeNull()
  expect(reloaded.get('douyu:6657')).toEqual(config)
  reloaded.set('douyu:6979222', config)
  expect(reloaded.getCompatible('douyu:6979222', ['douyu:6657'])).toEqual(config)
})
