import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Session } from './session'
import { apiClient } from './apiClient'
import { primeMediaElement } from '../test/setup'
import type { MediaDescriptor } from '../core/types'
import type { BufferState } from '../../electron/bufferManager'

let session: Session
beforeEach(() => vi.useFakeTimers())
afterEach(() => { session?.dispose(); vi.useRealTimers() })

async function harness(_profile: boolean) {
  session = new Session({ createSampler: () => null })
  const source: MediaDescriptor = { kind: 'progressive', url: 'app://app/buffer/old.mp4', label: '直播', input: 'https://page.invalid',
    viaProxy: false, loop: false, sourceQuality: 'high', sourceQualities: [{ id: 'high', label: '高清' }, { id: 'low', label: '流畅' }] }
  await session.loadSource('official', source)
  await session.loadSource('commentary', { ...source, sourceQuality: undefined, sourceQualities: undefined })
  for (const role of ['official', 'commentary'] as const) primeMediaElement(session.engine.element(role), { duration: 600, currentTime: 100 })
  await session.applyOffset(5)
  session.autoSync.authorize()
  await session.engine.setPlaying(true)
  const switchQuality = vi.spyOn(apiClient, 'switchQuality').mockResolvedValue({ ok: true, value: { ok: true, stream: {
    platform: 'youtube', kind: 'progressive', url: 'app://app/buffer/new.mp4', label: '新画质', channel: 'id', requiresProxy: false,
    quality: 'low', qualities: source.sourceQualities,
  } } })
  const sync = vi.spyOn(session.autoSync, 'run').mockResolvedValue({ applied: true } as any)
  return { switchQuality, sync }
}

describe('quality restart synchronization', () => {
  it('does not reauthorize or automatically align after manual adjustment', async () => {
    const h = await harness(true)
    await session.applyOffset(4)
    const authorize = vi.spyOn(session.autoSync, 'authorize')
    await session.changeSourceQuality('official', 'low')
    expect(h.sync).not.toHaveBeenCalled()
    expect(authorize).not.toHaveBeenCalled()
    expect(session.autoSync.autoApplyAuthorized).toBe(false)
  })
  it('resets that role rewind and synchronizes exactly once after a successful switch', async () => {
    const h = await harness(true)
    await session.changeSourceQuality('official', 'low')
    expect(h.switchQuality).toHaveBeenCalledWith('official', 'low')
    expect(session.flush().appliedRewind.official).toBe(0)
    expect(session.flush().media.official.descriptor?.sourceQuality).toBe('low')
    expect(h.sync).toHaveBeenCalledTimes(1)
    expect(session.engine.element('official').paused).toBe(false)
  })

  it('re-syncs in frame matching mode after both sources are ready', async () => {
    const h = await harness(false)
    await session.changeSourceQuality('official', 'low')
    expect(session.profileFor('official')).toBeNull()
    expect(session.snapshot.autoSync.ready).toBe(true)
    expect(h.sync).toHaveBeenCalledTimes(1)
  })

  it('suppresses duplicate requests and discards a late response after unloading', async () => {
    const h = await harness(true)
    let settle!: (result: any) => void
    h.switchQuality.mockImplementationOnce(() => new Promise((resolve) => { settle = resolve }))
    const pending = session.changeSourceQuality('official', 'low')
    await session.changeSourceQuality('official', 'low')
    session.unloadSource('official')
    settle({ ok: true, value: { ok: true, stream: {} } })
    await pending
    expect(h.switchQuality).toHaveBeenCalledTimes(1)
    expect(session.engine.getState().official.descriptor).toBeNull()
    expect(h.sync).not.toHaveBeenCalled()
  })

  it('offers immediate sync when the automatic attempt fails', async () => {
    const h = await harness(true)
    h.sync.mockResolvedValue({ applied: false } as any)
    await session.changeSourceQuality('official', 'low')
    expect(h.sync).toHaveBeenCalledTimes(1)
    expect(session.flush().notices[0]?.text).toContain('点击「自动对齐」')
  })

  it('does not direct a single source to automatic alignment after changing quality', async () => {
    const h = await harness(true)
    session.unloadSource('commentary')
    await session.changeSourceQuality('official', 'low')
    expect(session.flush().notices[0]?.text).toBe('画质已切换')
    expect(h.sync).not.toHaveBeenCalled()
  })

  it('preserves pause and suggests sync after playback resumes', async () => {
    const h = await harness(true)
    await session.engine.setPlaying(false)
    await session.changeSourceQuality('official', 'low')
    expect(session.engine.element('official').paused).toBe(true)
    expect(h.sync).not.toHaveBeenCalled()
    expect(session.flush().notices[0]?.text).toContain('恢复两路播放')
  })

  it('honors a user pause click that arrives while switchQuality is in flight', async () => {
    const h = await harness(true)
    let settle!: (result: any) => void
    h.switchQuality.mockImplementationOnce(() => new Promise((resolve) => { settle = resolve }))
    const pending = session.changeSourceQuality('official', 'low')
    await session.setPlaying(false)
    settle({
      ok: true,
      value: {
        ok: true,
        stream: {
          platform: 'youtube', kind: 'progressive', url: 'app://app/buffer/new.mp4', label: '新画质', channel: 'id',
          requiresProxy: false, quality: 'low', qualities: [{ id: 'high', label: '高清' }, { id: 'low', label: '流畅' }],
        },
      },
    })
    await pending
    expect(session.engine.element('official').paused).toBe(true)
    expect(h.sync).not.toHaveBeenCalled()
  })
})


it('keeps the confirmed video room and raw input through quality replacement', async () => {
  const h = await harness(false)
  const old = session.engine.getState().official.descriptor!
  await session.loadSource('official', { ...old, platform: 'douyu', input: '6657', sourceRoom: '6979222' })
  h.switchQuality.mockResolvedValueOnce({ ok: true, value: { ok: true, stream: {
    platform: 'douyu', channel: '6979222', sourceRoom: '6979222', danmakuRoom: '6979222', kind: 'progressive', label: '斗鱼 6979222',
    url: 'app://app/media/quality', requiresProxy: false, quality: 'low', qualities: old.sourceQualities,
  } } })
  await session.changeSourceQuality('official', 'low')
  expect(session.engine.getState().official.descriptor).toMatchObject({ input: '6657', sourceRoom: '6979222' })
})

describe('Huya & Bilibili quality fallback notices, sync preservation, and HEVC rollback', () => {
  it('preserves buffer, rewind, and autoSync when Bilibili no-op downgrades or probe fails', async () => {
    const h = await harness(true)
    const oldUrl = 'app://app/buffer/bili-250/stream.mp4'
    await session.loadSource('official', {
      kind: 'progressive', url: oldUrl, label: '哔哩哔哩直播 · 6', input: 'https://live.bilibili.com/6',
      viaProxy: false, loop: false, platform: 'bilibili', sourceQuality: '250', bufferGeneration: 1,
      sourceQualities: [{ id: '10000', label: '原画' }, { id: '250', label: '超清' }],
    })
    primeMediaElement(session.engine.element('official'), { duration: 600, currentTime: 100 })
    await session.applyOffset(4)
    const loadSpy = vi.spyOn(session, 'loadSource')
    const cancelSpy = vi.spyOn(session.autoSync, 'cancel')

    // 1. Buffer-preserving no-op downgrade: must NOT reload, reset rewind, or cancel autoSync!
    h.switchQuality.mockResolvedValueOnce({
      ok: true,
      value: {
        ok: true,
        stream: {
          platform: 'bilibili', kind: 'progressive', url: oldUrl, label: '哔哩哔哩直播 · 6', channel: '6', requiresProxy: false,
          quality: '250', bufferGeneration: 1,
          qualities: [{ id: '10000', label: '原画', requiresLogin: true }, { id: '250', label: '超清' }],
          notes: ['所选画质不可用，已切换为超清（请检查哔哩哔哩登录状态或该直播间画质限制）'],
        },
      },
    })
    await session.changeSourceQuality('official', '10000')
    expect(loadSpy).not.toHaveBeenCalled()
    expect(cancelSpy).not.toHaveBeenCalled()
    expect(h.sync).not.toHaveBeenCalled()
    expect(session.flush().appliedRewind.official).toBeGreaterThan(0)
    expect(session.flush().media.official.descriptor?.sourceQualities?.[0]).toMatchObject({ id: '10000', requiresLogin: true })
    expect(session.flush().notices[0]).toMatchObject({
      kind: 'warn',
      text: '所选画质不可用，已切换为超清（请检查哔哩哔哩登录状态或该直播间画质限制）',
    })

    // 2. Probe failure: must NOT cancel autoSync or disturb active playback!
    h.switchQuality.mockResolvedValueOnce({
      ok: true,
      value: { ok: false, failure: { code: 'upstream-error', message: '服务器返回 HTTP 403', stage: 'http', source: 'page', status: 403 } },
    })
    await session.changeSourceQuality('official', '10000')
    expect(loadSpy).not.toHaveBeenCalled()
    expect(cancelSpy).not.toHaveBeenCalled()
    expect(session.flush().media.official.descriptor?.url).toBe(oldUrl)
  })

  it('surfaces Bilibili downgrade notes instead of claiming success when switching lands on another lower AVC tier', async () => {
    const h = await harness(true)
    session.unloadSource('commentary')
    await session.loadSource('official', {
      kind: 'progressive', url: 'app://app/buffer/bili-150/stream.mp4', label: '哔哩哔哩直播 · 6', input: 'https://live.bilibili.com/6',
      viaProxy: false, loop: false, platform: 'bilibili', sourceQuality: '150', bufferGeneration: 1,
      sourceQualities: [{ id: '10000', label: '原画' }, { id: '400', label: '蓝光' }, { id: '150', label: '高清' }],
    })
    primeMediaElement(session.engine.element('official'), { duration: 600, currentTime: 100 })
    h.switchQuality.mockResolvedValueOnce({
      ok: true,
      value: {
        ok: true,
        stream: {
          platform: 'bilibili', kind: 'progressive', url: 'app://app/buffer/bili-400/stream.mp4', label: '哔哩哔哩直播 · 6', channel: '6', requiresProxy: false,
          quality: '400', bufferGeneration: 2,
          qualities: [{ id: '10000', label: '原画' }, { id: '400', label: '蓝光' }, { id: '150', label: '高清' }],
          notes: ['所选画质不可用，已切换为蓝光'],
        },
      },
    })

    await session.changeSourceQuality('official', '10000')
    expect(session.flush().media.official.descriptor?.sourceQuality).toBe('400')
    expect(session.flush().notices[0]).toMatchObject({ kind: 'warn', text: '所选画质不可用，已切换为蓝光' })
    expect(session.flush().notices.some(notice => notice.text === '画质已切换')).toBe(false)
  })

  it('mounts the third-tier fallback stream when Huya HEVC rollback hits 403 on previous tier, and continues checking if third tier is also HEVC', async () => {
    const h = await harness(true)
    session.unloadSource('commentary')
    const qualities = [
      { id: '14100', label: '2K HDR', videoCodec: 'hevc' as const, hdr: true as const },
      { id: '10000', label: '原画 HEVC', videoCodec: 'hevc' as const },
      { id: '0', label: '原画' },
      { id: '8000', label: '蓝光 8M' },
    ]
    await session.loadSource('official', {
      kind: 'progressive', url: 'app://app/buffer/huya-0/stream.mp4', label: '虎牙 123456', input: 'https://www.huya.com/123456',
      viaProxy: false, loop: false, platform: 'huya', sourceQuality: '0', bufferGeneration: 1, sourceQualities: qualities,
    })
    const video = session.engine.element('official')
    primeMediaElement(video)
    await session.setPlaying(true)
    Object.defineProperty(video, 'readyState', { configurable: true, value: 1 })
    h.switchQuality
      // Switch 0 -> 14100 (HEVC black screen)
      .mockResolvedValueOnce({
        ok: true,
        value: {
          ok: true,
          stream: {
            platform: 'huya', kind: 'progressive', url: 'app://app/buffer/huya-14100/stream.mp4', label: '虎牙 123456', channel: '123456', requiresProxy: false,
            quality: '14100', videoCodec: 'hevc', bufferGeneration: 2, qualities,
          },
        },
      })
      // Rollback requests 0, backend gets 403 on 0 & 14100 and returns third tier 10000 (ALSO HEVC -> still black!)
      .mockResolvedValueOnce({
        ok: true,
        value: {
          ok: true,
          stream: {
            platform: 'huya', kind: 'progressive', url: 'app://app/buffer/huya-10000/stream.mp4', label: '虎牙 123456', channel: '123456', requiresProxy: false,
            quality: '10000', videoCodec: 'hevc', bufferGeneration: 3, qualities,
          },
        },
      })
      // Verifying 10000 also times out -> switches to compatible AVC 8000!
      .mockResolvedValueOnce({
        ok: true,
        value: {
          ok: true,
          stream: {
            platform: 'huya', kind: 'progressive', url: 'app://app/buffer/huya-8000/stream.mp4', label: '虎牙 123456', channel: '123456', requiresProxy: false,
            quality: '8000', bufferGeneration: 4, qualities,
          },
        },
      })

    const pending = session.changeSourceQuality('official', '14100')
    await vi.advanceTimersByTimeAsync(25_000)
    await pending
    expect(h.switchQuality.mock.calls).toEqual([['official', '14100'], ['official', '0'], ['official', '8000']])
    expect(session.flush().media.official.descriptor).toMatchObject({
      sourceQuality: '8000',
      url: 'app://app/buffer/huya-8000/stream.mp4',
    })
    expect(session.flush().notices[0]).toMatchObject({
      kind: 'warn',
      text: '虎牙 2K HDR 未正常出画，已自动切换为 蓝光 8M',
    })
  })

  it('verifies HEVC first frame on Bilibili initial auto-load and on manual switches downgraded to another HEVC tier', async () => {
    const h = await harness(true)
    session.unloadSource('commentary')
    const qualities = [
      { id: '10000', label: '原画', videoCodec: 'hevc' as const },
      { id: '400', label: '蓝光', videoCodec: 'hevc' as const },
      { id: '250', label: '超清' },
      { id: '150', label: '高清' },
    ]
    const video = session.engine.element('official')
    primeMediaElement(video)
    Object.defineProperty(video, 'readyState', { configurable: true, value: 1 })

    // 1. Initial auto-load lands on Bilibili 10000/HEVC and black-screens -> auto switches to AVC 250!
    h.switchQuality.mockResolvedValueOnce({
      ok: true,
      value: {
        ok: true,
        stream: {
          platform: 'bilibili', kind: 'progressive', url: 'app://app/buffer/bili-250/stream.mp4', label: '哔哩哔哩直播 · 6', channel: '6', requiresProxy: false,
          quality: '250', bufferGeneration: 2, qualities,
        },
      },
    })
    await session.loadSource('official', {
      kind: 'progressive', url: 'app://app/buffer/bili-10000-hevc/stream.mp4', label: '哔哩哔哩直播 · 6', input: 'https://live.bilibili.com/6',
      viaProxy: false, loop: false, platform: 'bilibili', sourceQuality: '10000', videoCodec: 'hevc', bufferGeneration: 1, sourceQualities: qualities,
    })
    await vi.advanceTimersByTimeAsync(11_000)
    expect(h.switchQuality).toHaveBeenCalledWith('official', '250')
    expect(session.flush().media.official.descriptor).toMatchObject({ sourceQuality: '250', url: 'app://app/buffer/bili-250/stream.mp4' })
    expect(session.flush().notices[0]).toMatchObject({ kind: 'warn', text: '哔哩哔哩 原画 未正常出画，已自动切换为 超清' })

    // 2. Manual switch 250 -> 10000 downgraded by backend to 400/HEVC (actual !== requested):
    // must STILL verify HEVC first frame and rollback (mounting 150 when 250 degrades to 150)!
    h.switchQuality.mockClear()
    h.switchQuality
      .mockResolvedValueOnce({
        ok: true,
        value: {
          ok: true,
          stream: {
            platform: 'bilibili', kind: 'progressive', url: 'app://app/buffer/bili-400-hevc/stream.mp4', label: '哔哩哔哩直播 · 6', channel: '6', requiresProxy: false,
            quality: '400', videoCodec: 'hevc', bufferGeneration: 3, qualities,
          },
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        value: {
          ok: true,
          stream: {
            platform: 'bilibili', kind: 'progressive', url: 'app://app/buffer/bili-150/stream.mp4', label: '哔哩哔哩直播 · 6', channel: '6', requiresProxy: false,
            quality: '150', bufferGeneration: 4, qualities,
          },
        },
      })
    const pending = session.changeSourceQuality('official', '10000')
    await vi.advanceTimersByTimeAsync(11_000)
    await pending
    expect(h.switchQuality.mock.calls).toEqual([['official', '10000'], ['official', '250']])
    expect(session.flush().media.official.descriptor).toMatchObject({ sourceQuality: '150', url: 'app://app/buffer/bili-150/stream.mp4' })
    expect(session.flush().notices[0]).toMatchObject({ kind: 'warn', text: '哔哩哔哩 蓝光 未正常出画，已自动切换为 高清' })
  })

  it('syncs full metadata during initial HEVC recovery even when buffer URL rotation event arrives before switchQuality IPC returns', async () => {
    let emitBuffer!: (state: import('../../electron/bufferManager').BufferState) => void
    const subSpy = vi.spyOn(apiClient, 'subscribeBuffer').mockImplementation(listener => {
      emitBuffer = listener
      return () => {}
    })
    try {
      const h = await harness(true)
      session.unloadSource('commentary')
      const qualities = [
        { id: '10000', label: '原画', videoCodec: 'hevc' as const },
        { id: '250', label: '超清' },
      ]
      const video = session.engine.element('official')
      primeMediaElement(video)
      Object.defineProperty(video, 'readyState', { configurable: true, value: 1 })

      let resolveSwitch!: (value: any) => void
      h.switchQuality.mockImplementationOnce(() => new Promise(resolve => { resolveSwitch = resolve }))
      await session.loadSource('official', {
        kind: 'progressive', url: 'app://app/buffer/s1/official/g1/index.m3u8', label: '哔哩哔哩直播 · 6', input: 'https://live.bilibili.com/6',
        viaProxy: false, loop: false, platform: 'bilibili', sourceQuality: '10000', videoCodec: 'hevc', bufferGeneration: 1, sourceQualities: qualities,
      })
      // Let initial HEVC picture wait time out and trigger switchQuality('official', '250').
      await vi.advanceTimersByTimeAsync(10_500)
      expect(h.switchQuality).toHaveBeenCalledWith('official', '250')
      const loadSpy = vi.spyOn(session.engine, 'load')

      // Simulate commit() emitting BufferState with the new URL BEFORE the IPC returns!
      const newUrl = 'app://app/buffer/s1/official/g2/index.m3u8'
      emitBuffer({ role: 'official', state: 'ready', seconds: 4, hasVideo: true, completeSegments: 2, generation: 'g2', url: newUrl })
      expect(loadSpy).not.toHaveBeenCalled()

      // Now IPC resolves with complete new metadata.
      resolveSwitch({
        ok: true,
        value: {
          ok: true,
          stream: {
            platform: 'bilibili', kind: 'progressive', url: newUrl, label: '哔哩哔哩直播 · 6', channel: '6', requiresProxy: false,
            quality: '250', bufferGeneration: 2, qualities,
          },
        },
      })
      await vi.advanceTimersByTimeAsync(50)
      const desc = session.flush().media.official.descriptor!
      expect(desc).toMatchObject({ url: newUrl, sourceQuality: '250', bufferGeneration: 2 })
      expect(desc.videoCodec).toBeUndefined()
      expect(loadSpy).toHaveBeenCalledTimes(1)
    } finally {
      subSpy.mockRestore()
    }
  })

  it('verifies the final mounted HEVC candidate even when recovery budget reaches 0 and succeeds without a black-screen alert when picture arrives', async () => {
    const h = await harness(true)
    session.unloadSource('commentary')
    const qualities = [
      { id: '20000', label: '4K', videoCodec: 'hevc' as const },
      { id: '14100', label: '2K HDR', videoCodec: 'hevc' as const, hdr: true as const },
      { id: '10000', label: '原画 HEVC', videoCodec: 'hevc' as const },
      { id: '8000', label: '蓝光 8M', videoCodec: 'hevc' as const },
    ]
    const video = session.engine.element('official')
    primeMediaElement(video)
    Object.defineProperty(video, 'readyState', { configurable: true, value: 1 })
    Object.defineProperty(video, 'videoWidth', { configurable: true, value: 1920 })
    Object.defineProperty(video, 'videoHeight', { configurable: true, value: 1080 })

    let switchCount = 0
    h.switchQuality.mockImplementation(async (_role, target) => {
      switchCount++
      if (switchCount === 3) {
        // 3rd (budget-exhausting) switch mounts a working HEVC tier -> readyState becomes 4!
        Object.defineProperty(video, 'readyState', { configurable: true, value: 4 })
      }
      return {
        ok: true,
        value: {
          ok: true,
          stream: {
            platform: 'huya', kind: 'progressive', url: `app://app/buffer/huya-${target}/stream.mp4`, label: '虎牙 123456', channel: '123456', requiresProxy: false,
            quality: target, videoCodec: 'hevc', bufferGeneration: switchCount + 1, qualities,
          },
        },
      }
    })
    await session.loadSource('official', {
      kind: 'progressive', url: 'app://app/buffer/huya-20000/stream.mp4', label: '虎牙 123456', input: 'https://www.huya.com/123456',
      viaProxy: false, loop: false, platform: 'huya', sourceQuality: '20000', videoCodec: 'hevc', bufferGeneration: 1, sourceQualities: qualities,
    })
    await vi.advanceTimersByTimeAsync(35_000)
    expect(switchCount).toBe(3)
    expect(session.flush().notices.some(n => n.text.includes('请切换清晰度'))).toBe(false)
    expect(session.flush().notices[0]).toMatchObject({ kind: 'warn', text: expect.stringContaining('已自动切换为') })
  })

  it('syncs reconnect metadata on same-container buffer events without reload and remounts once on cross-container URL rotation', async () => {
    let emitBuffer!: (state: import('../../electron/bufferManager').BufferState) => void
    const subSpy = vi.spyOn(apiClient, 'subscribeBuffer').mockImplementation(listener => {
      emitBuffer = listener
      return () => {}
    })
    try {
      await harness(true)
      session.unloadSource('commentary')
      const url1 = 'app://app/buffer/s1/official/g1/index.m3u8'
      await session.loadSource('official', {
        kind: 'progressive', url: url1, label: '哔哩哔哩直播 · 6', input: 'https://live.bilibili.com/6',
        viaProxy: false, loop: false, platform: 'bilibili', sourceQuality: '10000', videoCodec: 'hevc', bufferGeneration: 1,
        sourceQualities: [{ id: '10000', label: '原画', videoCodec: 'hevc' }, { id: '400', label: '蓝光', videoCodec: 'hevc' }, { id: '250', label: '超清' }],
      }, { skipHevcRecovery: true })
      const loadSpy = vi.spyOn(session.engine, 'load')

      // Same-container reconnect: metadata updates in-place with ZERO engine.load() call.
      emitBuffer({
        role: 'official', state: 'ready', seconds: 6, url: url1, generation: 'g1',
        stream: { quality: '400', videoCodec: 'hevc', bufferGeneration: 1 },
      })
      expect(loadSpy).not.toHaveBeenCalled()
      expect(session.flush().media.official.descriptor).toMatchObject({ url: url1, sourceQuality: '400', videoCodec: 'hevc', bufferGeneration: 1 })

      // Cross-container reconnect: URL rotates with full synced metadata -> mounts ONCE with complete descriptor!
      const url2 = 'app://app/buffer/s1/official/g2/index.m3u8'
      emitBuffer({
        role: 'official', state: 'ready', seconds: 4, url: url2, generation: 'g2',
        stream: { quality: '250', bufferGeneration: 2 },
      })
      await vi.advanceTimersByTimeAsync(20)
      expect(loadSpy).toHaveBeenCalledTimes(1)
      expect(session.flush().media.official.descriptor).toMatchObject({ url: url2, sourceQuality: '250', bufferGeneration: 2 })
      expect(session.flush().media.official.descriptor?.videoCodec).toBeUndefined()
    } finally {
      subSpy.mockRestore()
    }
  })

  it('defers rotated buffer events while qualityBusy is true and flushes them after a failed switch without regressing to older generations', async () => {
    const bufferListeners: Array<(state: BufferState) => void> = []
    const subSpy = vi.spyOn(apiClient, 'subscribeBuffer').mockImplementation(listener => {
      bufferListeners.push(listener)
      return () => {
        const idx = bufferListeners.indexOf(listener)
        if (idx >= 0) bufferListeners.splice(idx, 1)
      }
    })
    const emitBuffer = (state: BufferState) => {
      for (const listener of [...bufferListeners]) listener(state)
    }
    try {
      await harness(true)
      session.unloadSource('commentary')
      const url1 = 'app://app/buffer/s1/official/g1/index.m3u8'
      const url2 = 'app://app/buffer/s1/official/g2/index.m3u8'
      await session.loadSource('official', {
        kind: 'progressive', url: url1, label: '哔哩哔哩直播 · 6', input: 'https://live.bilibili.com/6',
        viaProxy: false, loop: false, platform: 'bilibili', sourceQuality: '250', bufferGeneration: 1,
        sourceQualities: [{ id: '400', label: '蓝光' }, { id: '250', label: '超清' }],
      }, { skipHevcRecovery: true })
      const loadSpy = vi.spyOn(session.engine, 'load')

      let finishSwitch!: (value: unknown) => void
      vi.spyOn(apiClient, 'switchQuality').mockImplementationOnce(() => new Promise(resolve => {
        finishSwitch = resolve
      }) as never)

      const switching = session.changeSourceQuality('official', '400')
      expect(session.flush().qualityBusy.official).toBe(true)

      // Emit a cross-container rotated URL while qualityBusy is true -> must NOT mount yet!
      emitBuffer({
        role: 'official', state: 'ready', seconds: 4, url: url2, generation: 'g2',
        stream: { quality: '250', bufferGeneration: 2 },
      })
      await vi.advanceTimersByTimeAsync(10)
      expect(loadSpy).not.toHaveBeenCalled()

      // Switch fails -> qualityBusy clears and deferred rotated URL mounts immediately!
      finishSwitch({ ok: true, value: { ok: false, failure: { code: 'upstream-error', message: '切档失败' } } })
      await switching
      await vi.advanceTimersByTimeAsync(20)

      expect(session.flush().qualityBusy.official).toBe(false)
      expect(loadSpy).toHaveBeenCalledTimes(1)
      expect(session.flush().media.official.descriptor).toMatchObject({ url: url2, sourceQuality: '250', bufferGeneration: 2 })

      // A stale older generation event must NOT regress descriptor back to url1!
      emitBuffer({
        role: 'official', state: 'ready', seconds: 6, url: url1, generation: 'g1',
        stream: { quality: '250', bufferGeneration: 1 },
      })
      await vi.advanceTimersByTimeAsync(20)
      expect(loadSpy).toHaveBeenCalledTimes(1)
      expect(session.flush().media.official.descriptor).toMatchObject({ url: url2, bufferGeneration: 2 })
    } finally {
      subSpy.mockRestore()
    }
  })

  it('cancels initial HEVC check on cross-container URL rotation and clears qualityBusy if unloadSource/loadSource supersedes a hanging recovery IPC', async () => {
    const bufferListeners: Array<(state: BufferState) => void> = []
    const subSpy = vi.spyOn(apiClient, 'subscribeBuffer').mockImplementation(listener => {
      bufferListeners.push(listener)
      return () => {
        const idx = bufferListeners.indexOf(listener)
        if (idx >= 0) bufferListeners.splice(idx, 1)
      }
    })
    const emitBuffer = (state: BufferState) => {
      for (const listener of [...bufferListeners]) listener(state)
    }
    try {
      await harness(true)
      session.unloadSource('commentary')
      const url1 = 'app://app/buffer/s1/official/hevc1/index.m3u8'
      const url2 = 'app://app/buffer/s1/official/avc2/index.m3u8'
      const switchSpy = vi.spyOn(apiClient, 'switchQuality')

      // Part A: initial HEVC on url1 awaiting picture -> rotated to AVC url2 -> old HEVC check MUST be cancelled!
      const video = session.engine.element('official')
      Object.defineProperty(video, 'videoWidth', { configurable: true, value: 0 })
      Object.defineProperty(video, 'videoHeight', { configurable: true, value: 0 })
      Object.defineProperty(video, 'readyState', { configurable: true, value: 1 })
      await session.loadSource('official', {
        kind: 'progressive', url: url1, label: '哔哩哔哩直播 · 6', input: 'https://live.bilibili.com/6',
        viaProxy: false, loop: false, platform: 'bilibili', sourceQuality: '10000', videoCodec: 'hevc', bufferGeneration: 1,
        sourceQualities: [{ id: '10000', label: '原画', videoCodec: 'hevc' }, { id: '250', label: '超清' }],
      })
      await vi.advanceTimersByTimeAsync(2000)

      emitBuffer({
        role: 'official', state: 'ready', seconds: 4, url: url2, generation: 'avc2',
        stream: { quality: '250', bufferGeneration: 2 },
      })
      await vi.advanceTimersByTimeAsync(12_000)
      expect(switchSpy).not.toHaveBeenCalled()
      expect(session.flush().media.official.descriptor).toMatchObject({ url: url2, sourceQuality: '250', bufferGeneration: 2 })

      // Part B: Hanging switchQuality IPC inside verifyInitialHevc superseded by unloadSource/loadSource -> qualityBusy MUST unlock immediately!
      let resolveHanging!: (value: unknown) => void
      switchSpy.mockImplementationOnce(() => new Promise(resolve => {
        resolveHanging = resolve
      }) as never)
      await session.loadSource('official', {
        kind: 'progressive', url: 'app://app/buffer/s1/official/hevc3/index.m3u8', label: '哔哩哔哩直播 · 6',
        input: 'https://live.bilibili.com/6', viaProxy: false, loop: false, platform: 'bilibili',
        sourceQuality: '10000', videoCodec: 'hevc', bufferGeneration: 3,
        sourceQualities: [{ id: '10000', label: '原画', videoCodec: 'hevc' }, { id: '250', label: '超清' }],
      })
      await vi.advanceTimersByTimeAsync(10_500)
      expect(switchSpy).toHaveBeenCalledTimes(1)
      expect(session.flush().qualityBusy.official).toBe(true)

      // Unload and load a fresh source while old IPC is still hanging -> qualityBusy MUST reset immediately!
      session.unloadSource('official')
      expect(session.flush().qualityBusy.official).toBe(false)
      await session.loadSource('official', {
        kind: 'progressive', url: 'app://app/buffer/s1/official/fresh4/index.m3u8', label: '哔哩哔哩直播 · 7',
        input: 'https://live.bilibili.com/7', viaProxy: false, loop: false, platform: 'bilibili',
        sourceQuality: '250', bufferGeneration: 4,
        sourceQualities: [{ id: '400', label: '蓝光' }, { id: '250', label: '超清' }],
      }, { skipHevcRecovery: true })
      expect(session.flush().qualityBusy.official).toBe(false)

      // New source can immediately switch quality even while old IPC is still unresolved, and late old resolution cannot touch busy state!
      switchSpy.mockResolvedValueOnce({
        ok: true,
        value: {
          ok: true,
          stream: {
            platform: 'bilibili', url: 'app://app/buffer/s1/official/fresh5/index.m3u8', kind: 'progressive',
            label: '哔哩哔哩直播 · 7', channel: '7', requiresProxy: false, quality: '400', bufferGeneration: 5,
            qualities: [{ id: '400', label: '蓝光' }, { id: '250', label: '超清' }],
          },
        },
      })
      await session.changeSourceQuality('official', '400')
      expect(session.flush().media.official.descriptor).toMatchObject({ sourceQuality: '400', bufferGeneration: 5 })
      expect(session.flush().qualityBusy.official).toBe(false)

      resolveHanging({ ok: true, value: { ok: false, failure: { code: 'upstream-error', message: 'late' } } })
      await vi.advanceTimersByTimeAsync(20)
      expect(session.flush().qualityBusy.official).toBe(false)
      expect(session.flush().media.official.descriptor).toMatchObject({ sourceQuality: '400', bufferGeneration: 5 })
    } finally {
      subSpy.mockRestore()
    }
  })

  it('preserves and flushes newer rotated buffer events arriving both before loadSource(B) and during engine.load(B) on successful quality switch', async () => {
    const bufferListeners: Array<(state: BufferState) => void> = []
    const subSpy = vi.spyOn(apiClient, 'subscribeBuffer').mockImplementation(listener => {
      bufferListeners.push(listener)
      return () => {
        const idx = bufferListeners.indexOf(listener)
        if (idx >= 0) bufferListeners.splice(idx, 1)
      }
    })
    const emitBuffer = (state: BufferState) => {
      for (const listener of [...bufferListeners]) listener(state)
    }
    try {
      await harness(true)
      session.unloadSource('commentary')
      const urlA = 'app://app/buffer/s1/official/g1/index.m3u8'
      const urlB = 'app://app/buffer/s1/official/g2/index.m3u8'
      const urlC = 'app://app/buffer/s1/official/g3/index.m3u8'
      const urlD = 'app://app/buffer/s1/official/g4/index.m3u8'
      const urlE = 'app://app/buffer/s1/official/g5/index.m3u8'
      await session.loadSource('official', {
        kind: 'progressive', url: urlA, label: '哔哩哔哩直播 · 6', input: 'https://live.bilibili.com/6',
        viaProxy: false, loop: false, platform: 'bilibili', sourceQuality: '250', bufferGeneration: 1,
        sourceQualities: [{ id: '400', label: '蓝光' }, { id: '250', label: '超清' }],
      }, { skipHevcRecovery: true })

      // Case 1: Rotation event C (gen 3) arrives BEFORE switchQuality returns B (gen 2) / before loadSource(B).
      let finishSwitch1!: (value: unknown) => void
      const switchSpy = vi.spyOn(apiClient, 'switchQuality').mockImplementationOnce(() => new Promise(resolve => {
        finishSwitch1 = resolve
      }) as never)
      const switching1 = session.changeSourceQuality('official', '400')
      expect(session.flush().qualityBusy.official).toBe(true)
      emitBuffer({
        role: 'official', state: 'ready', seconds: 4, url: urlC, generation: 'g3',
        stream: { quality: '400', bufferGeneration: 3 },
      })
      finishSwitch1({
        ok: true,
        value: {
          ok: true,
          stream: {
            platform: 'bilibili', url: urlB, kind: 'progressive', label: '哔哩哔哩直播 · 6',
            channel: '6', requiresProxy: false, quality: '400', bufferGeneration: 2,
            qualities: [{ id: '400', label: '蓝光' }, { id: '250', label: '超清' }],
          },
        },
      })
      await switching1
      await vi.advanceTimersByTimeAsync(20)
      expect(session.flush().qualityBusy.official).toBe(false)
      expect(session.flush().media.official.descriptor).toMatchObject({ url: urlC, sourceQuality: '400', bufferGeneration: 3 })

      // Case 2: Rotation event E (gen 5) arrives DURING await engine.load(D, gen 4) while changingSources & qualityBusy are both true!
      const origLoad = session.engine.load.bind(session.engine)
      let emitDuringLoad = true
      const loadSpy = vi.spyOn(session.engine, 'load').mockImplementation(async (role, desc) => {
        if (emitDuringLoad && desc.url === urlD) {
          emitDuringLoad = false
          emitBuffer({
            role: 'official', state: 'ready', seconds: 4, url: urlE, generation: 'g5',
            stream: { quality: '250', bufferGeneration: 5 },
          })
        }
        return origLoad(role, desc)
      })
      switchSpy.mockResolvedValueOnce({
        ok: true,
        value: {
          ok: true,
          stream: {
            platform: 'bilibili', url: urlD, kind: 'progressive', label: '哔哩哔哩直播 · 6',
            channel: '6', requiresProxy: false, quality: '250', bufferGeneration: 4,
            qualities: [{ id: '400', label: '蓝光' }, { id: '250', label: '超清' }],
          },
        },
      })
      await session.changeSourceQuality('official', '250')
      await vi.advanceTimersByTimeAsync(20)
      expect(session.flush().qualityBusy.official).toBe(false)
      expect(session.flush().media.official.descriptor).toMatchObject({ url: urlE, sourceQuality: '250', bufferGeneration: 5 })
      loadSpy.mockRestore()
    } finally {
      subSpy.mockRestore()
    }
  })

  it('aborts in-flight HEVC picture wait when a newer rotated buffer generation C arrives and mounts C without triggering stale fallback switch', async () => {
    const bufferListeners: Array<(state: BufferState) => void> = []
    const subSpy = vi.spyOn(apiClient, 'subscribeBuffer').mockImplementation(listener => {
      bufferListeners.push(listener)
      return () => {
        const idx = bufferListeners.indexOf(listener)
        if (idx >= 0) bufferListeners.splice(idx, 1)
      }
    })
    const emitBuffer = (state: BufferState) => {
      for (const listener of [...bufferListeners]) listener(state)
    }
    try {
      await harness(true)
      session.unloadSource('commentary')
      const urlA = 'app://app/buffer/s1/official/g1/index.m3u8'
      const urlB = 'app://app/buffer/s1/official/g2/index.m3u8'
      const urlC = 'app://app/buffer/s1/official/g3/index.m3u8'
      const qualities = [
        { id: '10000', label: '原画', videoCodec: 'hevc' as const },
        { id: '250', label: '超清' },
      ]
      await session.loadSource('official', {
        kind: 'progressive', url: urlA, label: '哔哩哔哩直播 · 6', input: 'https://live.bilibili.com/6',
        viaProxy: false, loop: false, platform: 'bilibili', sourceQuality: '250', bufferGeneration: 1,
        sourceQualities: qualities,
      }, { skipHevcRecovery: true })

      const video = session.engine.element('official')
      Object.defineProperty(video, 'videoWidth', { configurable: true, value: 0 })
      Object.defineProperty(video, 'videoHeight', { configurable: true, value: 0 })
      Object.defineProperty(video, 'readyState', { configurable: true, value: 1 })

      const switchSpy = vi.spyOn(apiClient, 'switchQuality').mockResolvedValueOnce({
        ok: true,
        value: {
          ok: true,
          stream: {
            platform: 'bilibili', url: urlB, kind: 'progressive', label: '哔哩哔哩直播 · 6',
            channel: '6', requiresProxy: false, quality: '10000', videoCodec: 'hevc', bufferGeneration: 2,
            qualities,
          },
        },
      })

      const switching = session.changeSourceQuality('official', '10000')
      await vi.advanceTimersByTimeAsync(2000)
      expect(session.flush().qualityBusy.official).toBe(true)
      expect(session.flush().media.official.descriptor).toMatchObject({ url: urlB, bufferGeneration: 2 })

      // Newer rotated AVC generation C arrives while waiting for HEVC picture on B -> MUST abort wait and mount C without fallback switch!
      emitBuffer({
        role: 'official', state: 'ready', seconds: 4, url: urlC, generation: 'g3',
        stream: { quality: '250', bufferGeneration: 3 },
      })
      await switching
      await vi.advanceTimersByTimeAsync(50)

      expect(switchSpy).toHaveBeenCalledTimes(1)
      expect(session.flush().qualityBusy.official).toBe(false)
      expect(session.flush().media.official.descriptor).toMatchObject({ url: urlC, sourceQuality: '250', bufferGeneration: 3 })
      expect(session.flush().media.official.descriptor?.videoCodec).toBeUndefined()
    } finally {
      subSpy.mockRestore()
    }
  })
})
