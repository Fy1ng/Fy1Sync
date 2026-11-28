import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DesktopNotifier, type NotificationLike } from './desktopNotifications'
import { createBackendRuntime } from './backendRuntime'
import { ActivityPreferencesStore } from './activityPreferences'
import { DanmakuFeatures } from './danmakuFeatures'
import type { SavedRoom, SavedRoomLiveEvent, SavedRoomMetadata } from './featureContracts'

class FakeNotification implements NotificationLike {
  readonly listeners = new Map<string, (() => void)[]>()
  shown = false
  closed = false
  constructor(readonly payload: { title: string; body: string }) {}
  show(): void { this.shown = true }
  close(): void { this.closed = true }
  on(event: 'click' | 'close' | 'failed', listener: () => void): this {
    const list = this.listeners.get(event) ?? []
    list.push(listener)
    this.listeners.set(event, list)
    return this
  }
  emit(event: 'click' | 'close' | 'failed'): void {
    for (const listener of this.listeners.get(event) ?? []) listener()
  }
}

describe('DesktopNotifier', () => {
  afterEach(() => { vi.useRealTimers() })

  it('retains active notifications against GC and restores/focuses the window on click', () => {
    vi.useFakeTimers()
    const created: FakeNotification[] = []
    const onActivate = vi.fn()
    const notifier = new DesktopNotifier({
      isSupported: () => true,
      create: payload => {
        const instance = new FakeNotification(payload)
        created.push(instance)
        return instance
      },
      onActivate,
      ttlMs: 10_000,
    })

    expect(notifier.show({ title: '收藏开播提醒', body: '测试主播（斗鱼）已开播' })).toBe(true)
    expect(notifier.activeCount).toBe(1)
    expect(created[0]?.shown).toBe(true)

    created[0]!.emit('click')
    expect(onActivate).toHaveBeenCalledTimes(1)
    expect(notifier.activeCount).toBe(0)

    notifier.show({ title: '收藏开播提醒', body: '第二位主播（虎牙）已开播' })
    expect(notifier.activeCount).toBe(1)
    vi.advanceTimersByTime(10_000)
    expect(notifier.activeCount).toBe(0)

    notifier.show({ title: '收藏开播提醒', body: '第三位主播（哔哩哔哩）已开播' })
    expect(notifier.activeCount).toBe(1)
    notifier.dispose()
    expect(created[2]?.closed).toBe(true)
    expect(notifier.activeCount).toBe(0)
    expect(notifier.show({ title: '已销毁', body: '不应再弹' })).toBe(false)
  })
})

describe('backendRuntime savedRoomSystemNotice cold-start synchronization', () => {
  const roots: string[] = []
  afterEach(() => {
    vi.useRealTimers()
    for (const root of roots.splice(0)) {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  function createHarness(userDataDir: string, collect: () => Promise<SavedRoomMetadata>, notifySavedRoomLive: (event: SavedRoomLiveEvent) => void) {
    let danmakuData: unknown
    let activityData: unknown
    return createBackendRuntime({
      userDataDir,
      proxy: { enabled: true, hosts: [], allowNonStandardPorts: false, requestTimeoutMs: 5000, maxRedirects: 0 },
      acquisition: { open: vi.fn(), stop: vi.fn(), switchQuality: vi.fn(), describe: vi.fn(() => null), subscribe: () => () => {} } as never,
      relay: { observe: () => () => {} } as never,
      danmaku: new DanmakuFeatures({ load: () => danmakuData, save: next => { danmakuData = next } }),
      resolveRoom: vi.fn(),
      activityPreferences: new ActivityPreferencesStore({ load: () => activityData, save: next => { activityData = next } }),
      createPipWindow: vi.fn(),
      chooseCaptureDestination: vi.fn(async () => null),
      validatePng: () => true,
      ffmpegPath: async () => 'ffmpeg',
      openExternal: async () => {},
      notifyLive: () => {},
      notifySavedRoomLive,
      roomMetadataCollector: collect,
    })
  }

  it('holds cold-start system notices until renderer syncs false, and persists false across restarts', async () => {
    vi.useFakeTimers()
    const now = Date.parse('2026-11-27T00:00:00Z')
    vi.setSystemTime(now)
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fy1sync-notice-boot-'))
    roots.push(userDataDir)

    let status: SavedRoomMetadata['status'] = 'offline'
    const collect = vi.fn(async (): Promise<SavedRoomMetadata> => ({
      roomId: '100',
      url: 'https://www.douyu.com/100',
      nickname: '测试主播',
      title: '比赛直播',
      avatarUrl: null,
      coverUrl: null,
      status,
      lastStartedAt: status === 'live' ? Date.now() : null,
      startTimeSource: status === 'live' ? 'platform' : null,
      collectedAt: Date.now(),
    }))
    const notifySavedRoomLive = vi.fn()
    const runtime1 = createHarness(userDataDir, collect, notifySavedRoomLive)
    try {
      const saved = await runtime1.api.invoke('saveRoom', { role: 'official', platform: 'douyu', input: '100', label: '测试主播' }, {})
      expect(saved.ok).toBe(true)
      if (!saved.ok) return
      const savedRoom = saved.value as SavedRoom
      await runtime1.api.invoke('setSavedRoomNotify', { id: savedRoom.id, notify: true }, {})
      await vi.advanceTimersByTimeAsync(1_000)
      expect(collect).toHaveBeenCalledTimes(1)

      // Room transitions to live BEFORE the renderer finishes mounting and sends savedRoomSystemNotice=false.
      status = 'live'
      await vi.advanceTimersByTimeAsync(60_000)
      expect(notifySavedRoomLive).not.toHaveBeenCalled()

      await runtime1.api.invoke('setSavedRoomSystemNotice', { enabled: false }, {})
      expect(notifySavedRoomLive).not.toHaveBeenCalled()
    } finally {
      await runtime1.dispose()
    }

    // Restart with the room recently offline on disk: persisted notice-settings.json keeps system notices suppressed immediately.
    status = 'offline'
    const runtime2 = createHarness(userDataDir, collect, notifySavedRoomLive)
    try {
      await runtime2.api.invoke('refreshSavedRooms', undefined, {})
      status = 'live'
      await vi.advanceTimersByTimeAsync(60_000)
      expect(notifySavedRoomLive).not.toHaveBeenCalled()
    } finally {
      await runtime2.dispose()
    }
  })
})
