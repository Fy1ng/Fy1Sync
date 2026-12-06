import { afterEach, describe, expect, it, vi } from 'vitest'
import { PipManager } from './pipManager'

afterEach(() => vi.useRealTimers())
function fixture() {
  vi.useFakeTimers(); vi.setSystemTime(100_000)
  const window = { id: 2, load: vi.fn(async () => {}), show: vi.fn(), close: vi.fn(), resize: vi.fn(), onClosed: vi.fn(() => () => {}) }
  const manager = new PipManager({ createWindow: () => window, source: () => ({ url: 'app://app/buffer/a/official/b/index.m3u8',
    label: 'test', platform: 'douyu', channel: '100', sourceRoom: '100', kind: 'hls', requiresProxy: false }) })
  return { manager, window }
}
describe('restricted enhanced PiP shell', () => {
  it.each(['bilibili', 'youtube', 'twitch'] as const)('does not treat %s room IDs as Douyu chat or sender authority', async platform => {
    const context = fixture()
    const sender = vi.fn(() => ({ accountId: 'default', canAttempt: true }))
    const manager = new PipManager({ createWindow: () => context.window, sendContext: sender, source: () => ({
      url: 'app://app/buffer/a/official/b/index.m3u8', label: platform, platform, channel: '100', sourceRoom: '100',
      danmakuRoom: '100', kind: 'hls', requiresProxy: false,
    }) })
    await manager.open('official')
    expect(manager.state().sendContext).toMatchObject({ room: null, canAttempt: false })
    expect(sender).not.toHaveBeenCalledWith('100')
    for (const room of ['100', 'huya:100', 'douyin:100']) {
      expect(manager.permitsRoom(2, room)).toBe(false)
      expect(manager.permits(2, 'reconnectDanmaku', { room })).toBe(false)
    }
    for (const method of ['activateDouyuRoom', 'sendComposedDouyuMessage', 'getDouyuRoomInsights', 'reportDouyuPlayback', 'getDanmakuRate', 'getDanmakuUserDetails']) {
      expect(manager.permits(2, method, { room: '100' })).toBe(false)
    }
    manager.dispose(); context.manager.dispose()
  })

  it.each(['douyu', 'direct'] as const)('uses only the main-provided Douyu room for %s', async platform => {
    const context = fixture()
    const manager = new PipManager({ createWindow: () => context.window,
      sendContext: () => ({ accountId: 'fixture', canAttempt: true }), source: () => ({
        url: 'app://app/buffer/a/official/b/index.m3u8', label: platform, platform,
        channel: '200', sourceRoom: '100', danmakuRoom: '200', kind: 'hls', requiresProxy: false,
      }) })
    await manager.open('official')
    expect(manager.state().sendContext).toMatchObject({ room: '100', canAttempt: true })
    expect(manager.permitsRoom(2, '100')).toBe(true)
    expect(manager.permitsRoom(2, '200')).toBe(false)
    expect(manager.permitsRoom(3, '100')).toBe(false)
    expect(manager.permits(2, 'sendComposedDouyuMessage', { room: '100' })).toBe(true)
    expect(manager.permits(2, 'sendComposedDouyuMessage', { room: '200' })).toBe(false)
    expect(manager.permits(2, 'getDouyuDelivery', { accountId: 'fixture', id: 'd1' })).toBe(true)
    expect(manager.permits(2, 'getDouyuDelivery', { accountId: 'other-account', id: 'd1' })).toBe(false)
    expect(manager.permits(3, 'getDouyuDelivery', { accountId: 'fixture', id: 'd1' })).toBe(false)
    manager.close()
    expect(manager.state().sendContext).toMatchObject({ room: null, canAttempt: false })
    expect(manager.permitsRoom(2, '100')).toBe(false)
    manager.dispose(); context.manager.dispose()
  })

  it('does not create chat or sender authority for an unassociated direct source', async () => {
    const context = fixture()
    const manager = new PipManager({ createWindow: () => context.window,
      sendContext: () => ({ accountId: 'fixture', canAttempt: true }), source: () => ({
        url: 'app://app/buffer/a/official/b/index.m3u8', label: 'direct', platform: 'direct',
        channel: '100', danmakuRoom: '100', kind: 'hls', requiresProxy: false,
      }) })
    await manager.open('official')
    expect(manager.state().sendContext).toMatchObject({ room: null, canAttempt: false })
    expect(manager.permitsRoom(2, '100')).toBe(false)
    expect(manager.permits(2, 'sendComposedDouyuMessage', { room: '100' })).toBe(false)
    manager.dispose(); context.manager.dispose()
  })

  it('preserves a redacted raw shell-loading failure and clears it after reopening', async () => {
    const f = fixture()
    f.window.load.mockRejectedValueOnce(Object.assign(new Error('load failed Cookie=PRIVATE_SESSION'), { code: 'ERR_FAILED' }))
    const failed = await f.manager.open('official')
    expect(failed).toMatchObject({ phase: 'failed', errorDetail: { code: 'ERR_FAILED' } })
    expect(JSON.stringify(failed)).not.toContain('PRIVATE_SESSION')
    await f.manager.open('official')
    expect(f.manager.state().errorDetail).toBeUndefined()
    f.manager.dispose()
  })
  it('grants only the selected Douyin chat room while denying Douyu account capabilities', async () => {
    const f = fixture()
    const manager = new PipManager({ createWindow: () => f.window,
      sendContext: () => ({ accountId: 'fixture', canAttempt: true }), source: () => ({
        url: 'app://app/buffer/a/commentary/b/index.m3u8', label: '抖音', platform: 'douyin',
        channel: '100', sourceRoom: '9000000000000000001', danmakuRoom: 'douyin:100', kind: 'hls', requiresProxy: false,
      }) })
    await manager.open('commentary')
    expect(manager.permits(2, 'getStreamPlayback', { id: 'commentary' })).toBe(true)
    expect(manager.permitsRoom(2, '100')).toBe(false)
    expect(manager.permitsRoom(2, 'huya:100')).toBe(false)
    expect(manager.permitsRoom(2, 'douyin:100')).toBe(true)
    expect(manager.permitsRoom(2, 'douyin:9000000000000000001')).toBe(false)
    expect(manager.permitsRoom(3, 'douyin:100')).toBe(false)
    expect(manager.state().sendContext).toMatchObject({ canAttempt: false, room: null })
    for (const method of ['activateDouyuRoom', 'sendComposedDouyuMessage', 'getDouyuRoomInsights', 'reportDouyuPlayback', 'getDanmakuRate', 'getDanmakuUserDetails']) {
      expect(manager.permits(2, method, { room: '100' })).toBe(false)
    }
    manager.dispose(); f.manager.dispose()
  })
  it('restricts watching reports to the PiP-owned Douyu source role', async () => {
    const f = fixture(); await f.manager.open('official')
    expect(f.manager.permits(2, 'getDouyuWatchState', undefined)).toBe(true)
    expect(f.manager.permits(2, 'reportDouyuWatchPlayback', { role: 'official' })).toBe(true)
    expect(f.manager.permits(2, 'reportDouyuWatchPlayback', { role: 'commentary' })).toBe(false)
    expect(f.manager.permits(3, 'reportDouyuWatchPlayback', { role: 'official' })).toBe(false)
    f.manager.dispose()
  })

  it.each(['huya', 'bilibili'] as const)('grants only namespaced read-only room access to %s even when a Douyu ID matches', async platform => {
    const f = fixture()
    const sender = vi.fn(() => ({ accountId: 'default', canAttempt: true }))
    const manager = new PipManager({ createWindow: () => f.window, sendContext: sender, source: () => ({
      url: 'app://app/buffer/a/commentary/b/index.m3u8', label: platform, platform, channel: '100', sourceRoom: '100', danmakuRoom: 'douyu:100', kind: 'hls', requiresProxy: false,
    }) })
    await manager.open('commentary')
    expect(manager.permitsRoom(2, `${platform}:100`)).toBe(true)
    expect(manager.permits(2, 'reconnectDanmaku', { room: `${platform}:100` })).toBe(true)
    expect(manager.permitsRoom(2, '100')).toBe(false)
    expect(manager.permitsRoom(3, `${platform}:100`)).toBe(false)
    expect(manager.permitsRoom(2, `${platform}:200`)).toBe(false)
    expect(manager.state().sendContext.room).toBeNull()
    expect(manager.state().sendContext.canAttempt).toBe(false)
    for (const method of ['activateDouyuRoom', 'sendComposedDouyuMessage', 'getDouyuRoomInsights', 'reportDouyuPlayback', 'getDanmakuRate', 'getDanmakuUserDetails']) {
      expect(manager.permits(2, method, { room: '100' })).toBe(false)
    }
    manager.dispose(); f.manager.dispose()
  })
  it('waits for its renderer and shares the existing buffer before transferring audio', async () => {
    const f = fixture()
    expect((await f.manager.open('official')).phase).toBe('opening')
    expect(f.window.show).not.toHaveBeenCalled()
    f.manager.report(2, { ready: true, playing: true, mediaTime: 30, frameCount: 1 })
    expect(f.manager.state()).toMatchObject({ phase: 'ready', audioOwner: 'pip', streamId: 'official' })
    expect(f.window.show).toHaveBeenCalledOnce()
    expect(f.manager.permits(2, 'getDouyuRoomInsights', { room: '101' })).toBe(false)
    expect(f.manager.permits(2, 'sendComposedDouyuMessage', { room: '100' })).toBe(true)
    expect(f.manager.permits(2, 'getDouyuDelivery', { accountId: 'fixture', id: 'd1' })).toBe(false)
    expect(f.manager.permits(2, 'executeDouyuRenewal', { planId: 'any' })).toBe(false)
    expect(f.manager.permits(3, 'reportEnhancedPip', {})).toBe(false)
    expect(f.manager.close()).toMatchObject({ phase: 'closed', audioOwner: 'main' })
    f.manager.dispose()
  })
  it('bounds stall recovery and restores audio ownership when recovery fails', async () => {
    const f = fixture(); await f.manager.open('official', { lowPower: true })
    for (let index = 0; index < 4; index++) {
      f.manager.report(2, { ready: true, playing: true, mediaTime: 30, frameCount: 1 })
      await vi.advanceTimersByTimeAsync(12_000)
    }
    expect(f.manager.state()).toMatchObject({ phase: 'failed', audioOwner: 'main', recoveryAttempts: 3 })
    f.manager.dispose()
  })
  it('reports missing frontend readiness instead of showing a blank working feature', async () => {
    const f = fixture(); await f.manager.open('official')
    await vi.advanceTimersByTimeAsync(20_000)
    expect(f.manager.state()).toMatchObject({ phase: 'failed', audioOwner: 'main' })
    expect(f.window.show).not.toHaveBeenCalled()
    expect(f.window.close).toHaveBeenCalledOnce()
    expect(f.manager.windowId()).toBeNull()
    expect(f.manager.permits(2, 'getEnhancedPip', {})).toBe(false)
    expect(() => f.manager.report(2, { ready: true, playing: true, mediaTime: 1, frameCount: 1 })).toThrow()
    f.manager.dispose()
    expect(f.window.close).toHaveBeenCalledOnce()
  })
  it('closes a hidden window when loading fails and permits an explicit reopen', async () => {
    const f = fixture()
    f.window.load.mockRejectedValueOnce(new Error('load failed'))
    expect(await f.manager.open('official')).toMatchObject({ phase: 'failed', audioOwner: 'main' })
    expect(f.window.close).toHaveBeenCalledOnce()
    expect(f.manager.windowId()).toBeNull()
    expect(await f.manager.open('official')).toMatchObject({ phase: 'opening' })
    f.manager.report(2, { ready: true, playing: true, mediaTime: 1, frameCount: 1 })
    expect(f.manager.state()).toMatchObject({ phase: 'ready', audioOwner: 'pip' })
    f.manager.dispose()
  })
  it('closes ready always-on-top windows when unresponsive or crashed and survives suspend/resume without false timeout', async () => {
    const f = fixture()
    await f.manager.open('official')
    f.manager.report(2, { ready: true, playing: true, mediaTime: 10, frameCount: 1 })
    expect(f.manager.state().phase).toBe('ready')

    // Suspend pauses watchdog; resuming after a long sleep does not falsely fail PiP.
    f.manager.suspend()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(f.manager.state().phase).toBe('ready')
    expect(f.window.close).not.toHaveBeenCalled()
    f.manager.resume()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(f.manager.state().phase).toBe('ready')

    // Renderer crash in ready phase closes the always-on-top window immediately.
    f.manager.handleCrash(2, { reason: 'crashed' })
    expect(f.manager.state()).toMatchObject({ phase: 'failed', audioOwner: 'main' })
    expect(f.window.close).toHaveBeenCalledOnce()
    expect(f.manager.windowId()).toBeNull()
    f.manager.dispose()
  })
})
