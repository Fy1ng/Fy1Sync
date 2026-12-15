import { describe, expect, it, vi } from 'vitest'
import { readOpenStream, StreamSessionError, StreamSessions } from './streamSessions'
import type { StreamId } from './streamIdentity'
import type { ResolveResult, ResolvedStream } from '../server/platforms'
import { StreamFailureError } from '../server/networkFailure'

function fixture() {
  let sequence = 0
  const selected = new Map<StreamId, ResolvedStream>()
  const source = (id: StreamId): ResolvedStream => ({ platform: 'direct', channel: 'fixture', kind: 'hls',
    url: `app://app/buffer/session/${id}/generation/index.m3u8`, label: id, requiresProxy: false })
  const port = {
    resolve: vi.fn(async (_input: string, _platform: unknown, id: StreamId): Promise<ResolveResult> => {
      const stream = source(id); selected.set(id, stream); return { ok: true, stream }
    }),
    switchQuality: vi.fn(async (id: StreamId): Promise<ResolveResult> => ({ ok: true, stream: source(id) })),
    restart: vi.fn(async (id: StreamId): Promise<ResolveResult> => ({ ok: true, stream: source(id) })),
    stop: vi.fn(async (id: StreamId) => { selected.delete(id) }),
    subscribe: vi.fn(() => () => {}), describe: (id: StreamId) => selected.get(id) ?? null,
  }
  const manager = new StreamSessions(port, 4, () => `stream-${String(++sequence).padStart(32, '0')}`)
  return { manager, port, source }
}
describe('independent stream sessions', () => {
  it('supports unlimited and user-selected counts without a fixed 256 ceiling and masks input credentials', async () => {
    const f = fixture()
    let maximum = 0, sequence = 0
    const manager = new StreamSessions(f.port, () => maximum, () => `stream-${String(++sequence).padStart(32, '0')}`)
    const listener = vi.fn()
    manager.subscribe(listener)
    for (let index = 0; index < 18; index++) await manager.open({ input: 'http://user:password@media.invalid/live.mp4' })
    expect(manager.snapshot()).toMatchObject({ maxExtraStreams: 0, sessions: expect.any(Array) })
    expect(manager.snapshot().sessions).toHaveLength(18)
    expect(JSON.stringify(manager.snapshot())).not.toContain('password')
    maximum = 300
    manager.refreshLimits()
    expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({ maxExtraStreams: 300 }))
    maximum = 18
    await expect(manager.open({ input: 'another' })).rejects.toMatchObject({ code: 'stream-limit' })
    await manager.dispose(); await f.manager.dispose()
  })

  it('accepts long signed source URLs within the memory bound', async () => {
    const f = fixture()
    const input = 'https://media.invalid/live?signature=' + 's'.repeat(16000)
    expect((await f.manager.open({ input })).phase).toBe('ready')
    expect(f.port.resolve).toHaveBeenCalledWith(input, undefined, expect.any(String), undefined, undefined)
    await f.manager.dispose()
  })
  it.each([
    [Object.assign(new Error('Cookie=PRIVATE https://signed.invalid/?token=PRIVATE'), { code: 'ENOTFOUND' }), '域名解析失败'],
    [new StreamFailureError({ stage: 'proxy', code: 'proxy-unreachable', message: 'original proxy failure' }), '无法连接取流代理'],
    [Object.assign(new Error('original certificate failure'), { code: 'CERT_HAS_EXPIRED' }), '服务器证书校验失败'],
    [{ status: 403, message: 'original HTTP failure' }, '服务器返回 HTTP 403'],
  ])('preserves the classified acquisition failure without leaking diagnostics', async (error, message) => {
    const f = fixture()
    f.port.resolve.mockRejectedValueOnce(error)
    const opened = await f.manager.open({ input: 'one' })
    expect(opened).toMatchObject({ phase: 'failed', error: message })
    expect(opened.error).not.toMatch(/PRIVATE|signed\.invalid|token=|Cookie|original/)
    expect(JSON.stringify(opened.errorDetail)).not.toContain('PRIVATE')
    expect(opened.errorDetail).toBeDefined()
    await f.manager.dispose()
  })
  it('accepts Huya room selections at the main-process session boundary', async () => {
    const f = fixture()
    const view = await f.manager.open({ input: '  huya.com/660000  ', platform: 'huya', quality: '8000' })
    expect(view.phase).toBe('ready')
    expect(f.port.resolve).toHaveBeenCalledWith('huya.com/660000', 'huya', view.id, '8000', undefined)
    await f.manager.dispose()
  })
  it('accepts Douyin room selections and quality changes for an independent stream', async () => {
    const f = fixture()
    const view = await f.manager.open({ input: '  live.douyin.com/100  ', platform: 'douyin', quality: 'origin' })
    expect(view.phase).toBe('ready')
    expect(f.port.resolve).toHaveBeenCalledWith('live.douyin.com/100', 'douyin', view.id, 'origin', undefined)
    await f.manager.switchQuality(view.id, 'hd')
    expect(f.port.switchQuality).toHaveBeenCalledWith(view.id, 'hd')
    await f.manager.dispose()
  })
  it('opens more than two streams and closes only the selected producer', async () => {
    const f = fixture()
    const streams = await Promise.all(['one', 'two', 'three'].map(input => f.manager.open({ input })))
    expect(new Set(streams.map(s => s.id)).size).toBe(3)
    await f.manager.switchQuality(streams[1]!.id, '720')
    expect(f.port.switchQuality).toHaveBeenCalledWith(streams[1]!.id, '720')
    await f.manager.close(streams[0]!.id)
    expect(f.manager.snapshot().sessions.map(s => s.id)).toEqual(streams.slice(1).map(s => s.id))
    expect(f.port.stop).toHaveBeenCalledTimes(1)
    await f.manager.dispose()
    expect(f.port.stop).toHaveBeenCalledTimes(3)
    expect(f.port.stop.mock.calls.flat()).not.toContain('official')
  })
  it('reserves capacity during lookup and rejects late results after close', async () => {
    const f = fixture()
    let settle!: (value: ResolveResult) => void
    f.port.resolve.mockImplementationOnce(() => new Promise(resolve => { settle = resolve }))
    const pending = f.manager.open({ input: 'one' })
    const outcome = expect(pending).rejects.toMatchObject({ code: 'stream-cancelled' })
    const id = f.manager.snapshot().sessions[0]!.id
    await f.manager.close(id)
    settle({ ok: true, stream: f.source(id) })
    await outcome
    expect(f.manager.snapshot().sessions).toEqual([])
    await f.manager.dispose()
  })
  it('rejects traversal, invalid platform and mutation of the synchronization roles', async () => {
    const f = fixture()
    await expect(f.manager.close('official')).rejects.toMatchObject({ code: 'invalid-arguments' })
    await expect(f.manager.open({ input: 'x', platform: 'bad' as 'direct' })).rejects.toMatchObject({ code: 'invalid-arguments' })
    await expect(f.manager.close('../x' as StreamId)).rejects.toMatchObject({ code: 'invalid-arguments' })
    expect(f.port.stop).not.toHaveBeenCalled()
    await f.manager.dispose()
  })
  it('returns detached snapshots and bounds concurrent resource reservations', async () => {
    const f = fixture()
    await Promise.all(['1', '2', '3', '4'].map(input => f.manager.open({ input })))
    f.manager.snapshot().sessions.length = 0
    await expect(f.manager.open({ input: '5' })).rejects.toMatchObject({ code: 'stream-limit' })
    expect(f.manager.snapshot().sessions).toHaveLength(4)
    await f.manager.dispose()
  })

  it('preserves ready phase and bufferGeneration on no-op switchQuality and keeps live playback on switch probe failure', async () => {
    const f = fixture()
    const phases: Array<{ phase: string; switching?: boolean; bufferGeneration?: number; error: string | null }> = []
    f.port.resolve.mockImplementationOnce(async (_input, _platform, id) => {
      const stream: ResolvedStream = {
        ...f.source(id),
        platform: 'bilibili',
        quality: '250',
        bufferGeneration: 1,
        qualities: [{ id: '10000', label: '原画' }, { id: '250', label: '超清' }],
      }
      f.port.describe = (role: StreamId) => (role === id ? stream : null)
      return { ok: true, stream }
    })
    const opened = await f.manager.open({ input: 'live.bilibili.com/6', platform: 'bilibili' })
    expect(opened).toMatchObject({ phase: 'ready', bufferGeneration: 1 })
    const unsubscribe = f.manager.subscribe(snap => {
      const item = snap.sessions.find(s => s.id === opened.id)
      if (item) phases.push({ phase: item.phase, switching: item.switching, bufferGeneration: item.bufferGeneration, error: item.error })
    })

    // No-op downgrade returning the exact same bufferGeneration must not transition through opening or bump bufferGeneration.
    f.port.switchQuality.mockResolvedValueOnce({
      ok: true,
      stream: {
        ...opened.stream!,
        notes: ['所选画质不可用，已切换为超清'],
      },
    })
    const noop = await f.manager.switchQuality(opened.id, '10000')
    expect(noop).toMatchObject({ phase: 'ready', bufferGeneration: 1, error: null })
    expect(phases.some(entry => entry.phase === 'opening')).toBe(false)
    expect(phases.some(entry => entry.switching === true)).toBe(true)

    // Probe failure while live stream is still described must keep phase='ready' (no failure overlay) and surface error.
    f.port.switchQuality.mockResolvedValueOnce({
      ok: false,
      failure: { code: 'upstream-error', reason: 'http-403', message: '服务器返回 HTTP 403', stage: 'http', source: 'page', status: 403 },
    })
    const failedProbe = await f.manager.switchQuality(opened.id, '10000')
    expect(failedProbe).toMatchObject({
      phase: 'ready',
      bufferGeneration: 1,
      stream: { quality: '250' },
      error: '服务器返回 HTTP 403',
    })
    expect(phases.some(entry => entry.phase === 'failed')).toBe(false)
    unsubscribe()
    await f.manager.dispose()
  })

  it('syncs reconnect quality/codec metadata without bumping bufferGeneration on same-container reconnect and bumps once on URL rotation', async () => {
    const f = fixture()
    let listener: ((state: import('./bufferManager').BufferState) => void) | undefined
    const port = {
      ...f.port,
      subscribe: vi.fn((cb: (state: import('./bufferManager').BufferState) => void) => { listener = cb; return () => {} }),
    }
    const manager = new StreamSessions(port, 4, () => `stream-${'c'.repeat(32)}`)
    let currentStream: ResolvedStream = {
      ...f.source(`stream-${'c'.repeat(32)}` as StreamId),
      platform: 'bilibili',
      quality: '10000',
      videoCodec: 'hevc',
      bufferGeneration: 1,
    }
    port.resolve.mockResolvedValueOnce({ ok: true, stream: currentStream })
    port.describe = () => currentStream

    const opened = await manager.open({ input: 'live.bilibili.com/6', platform: 'bilibili' })
    expect(opened).toMatchObject({ phase: 'ready', bufferGeneration: 1, stream: { quality: '10000', videoCodec: 'hevc' } })

    // Same-container reconnect: URL unchanged, quality changes 10000 -> 400 -> bufferGeneration stays 1!
    currentStream = { ...currentStream, quality: '400' }
    listener?.({
      role: opened.id,
      state: 'ready',
      seconds: 6,
      url: currentStream.url,
      stream: { quality: '400', videoCodec: 'hevc', bufferGeneration: 1 },
    })
    expect(manager.snapshot().sessions[0]).toMatchObject({
      bufferGeneration: 1,
      stream: { quality: '400', videoCodec: 'hevc', url: currentStream.url },
    })

    // Cross-container reconnect: URL rotates, videoCodec clears -> bufferGeneration bumps to 2!
    const rotatedUrl = currentStream.url.replace('/generation/', '/generation-2/')
    currentStream = { ...currentStream, url: rotatedUrl, quality: '250', videoCodec: undefined, bufferGeneration: 2 }
    listener?.({
      role: opened.id,
      state: 'ready',
      seconds: 4,
      url: rotatedUrl,
      stream: { quality: '250', bufferGeneration: 2 },
    })
    expect(manager.snapshot().sessions[0]).toMatchObject({
      bufferGeneration: 2,
      stream: { quality: '250', url: rotatedUrl },
    })
    expect(manager.snapshot().sessions[0]?.stream?.videoCodec).toBeUndefined()
    await manager.dispose()
    await f.manager.dispose()
  })

  it('transitions to phase=failed instead of ready when switchQuality fails after the old buffer has already failed', async () => {
    const f = fixture()
    let listener: ((state: import('./bufferManager').BufferState) => void) | undefined
    const port = {
      ...f.port,
      subscribe: vi.fn((cb: (state: import('./bufferManager').BufferState) => void) => { listener = cb; return () => {} }),
    }
    const manager = new StreamSessions(port, 4, () => `stream-${'d'.repeat(32)}`)
    const stream: ResolvedStream = {
      ...f.source(`stream-${'d'.repeat(32)}` as StreamId),
      platform: 'bilibili',
      quality: '250',
      bufferGeneration: 1,
      qualities: [{ id: '10000', label: '原画' }, { id: '250', label: '超清' }],
    }
    port.resolve.mockResolvedValueOnce({ ok: true, stream })
    port.describe = () => stream

    const opened = await manager.open({ input: 'live.bilibili.com/6', platform: 'bilibili' })
    expect(opened).toMatchObject({ phase: 'ready', bufferGeneration: 1 })

    // Old buffer dies before switchQuality fails (port.describe() still returns the old stream).
    listener?.({
      role: opened.id,
      state: 'failed',
      seconds: 0,
      url: stream.url,
      reason: 'upstream-ended',
    })
    port.switchQuality.mockResolvedValueOnce({
      ok: false,
      failure: { code: 'upstream-error', reason: 'http-403', message: '服务器返回 HTTP 403', stage: 'http', source: 'media', status: 403 },
    })

    const failedSwitch = await manager.switchQuality(opened.id, '10000')
    expect(failedSwitch).toMatchObject({
      phase: 'failed',
      error: '服务器返回 HTTP 403',
    })
    await manager.dispose()
    await f.manager.dispose()
  })

  it('re-resolves from saved input when restarting a session whose initial open failed', async () => {
    const f = fixture()
    f.port.resolve.mockResolvedValueOnce({ ok: false, failure: { code: 'upstream-error', message: '暂时离线' } })
    const failed = await f.manager.open({
      input: 'https://user:secret@media.invalid/live.m3u8',
      platform: 'direct',
      quality: '1080p',
      preferAdaptive: true,
      direct: { label: '自定义直链', headers: { Authorization: 'Bearer PRIVATE' } },
    })
    expect(failed).toMatchObject({ phase: 'failed', stream: null, error: expect.any(String) })
    expect(JSON.stringify(f.manager.snapshot())).not.toMatch(/secret|PRIVATE/)

    const recovered = await f.manager.restart(failed.id)
    expect(recovered).toMatchObject({ phase: 'ready', error: null })
    expect(f.port.restart).not.toHaveBeenCalled()
    expect(f.port.resolve).toHaveBeenCalledTimes(2)
    expect(f.port.resolve).toHaveBeenLastCalledWith(
      'https://user:secret@media.invalid/live.m3u8',
      'direct',
      failed.id,
      '1080p',
      true,
      { label: '自定义直链', headers: { Authorization: 'Bearer PRIVATE' } },
    )
    await f.manager.dispose()
  })

  it('redacts RTMP stream keys in snapshots while passing raw URL to resolve, and rejects control chars or explicit headers', async () => {
    const f = fixture()
    const raw = 'rtmps://edge.example.com:8443/live/SECRET_KEY_999?auth=TOKEN'
    const opened = await f.manager.open({ input: raw, platform: 'direct', direct: { label: '二路 RTMP' } })
    expect(opened.phase).toBe('ready')
    expect(opened.input).toBe('rtmps://edge.example.com:8443/')
    expect(JSON.stringify(f.manager.snapshot())).not.toMatch(/SECRET_KEY_999|TOKEN/)
    expect(f.port.resolve).toHaveBeenCalledWith(raw, 'direct', opened.id, undefined, undefined, { label: '二路 RTMP' })

    await expect(f.manager.open({ input: 'rtmp://edge.example.com/live/key\r\n', platform: 'direct' }))
      .rejects.toMatchObject({ code: 'invalid-arguments' })
    await expect(f.manager.open({ input: 'rtmp://edge.example.com/live/key', platform: 'direct', direct: { headers: {} } }))
      .rejects.toMatchObject({ code: 'invalid-arguments' })
    await expect(f.manager.open({ input: 'rtmp://edge.example.com/live/key', platform: 'direct', direct: { headers: { Referer: 'https://example.com/' } } }))
      .rejects.toMatchObject({ code: 'invalid-arguments' })
    await f.manager.dispose()
  })

  it('validates and forwards excludeVideoCodecs on open/restart and bumps bufferGeneration on same-URL codec fallback', async () => {
    const f = fixture()
    let listener: ((state: import('./bufferManager').BufferState) => void) | undefined
    let describeNull = false
    const port = {
      ...f.port,
      subscribe: vi.fn((cb: (state: import('./bufferManager').BufferState) => void) => {
        listener = cb
        return () => { listener = undefined }
      }),
      describe: (id: StreamId) => (describeNull ? null : f.port.describe(id)),
    }
    const manager = new StreamSessions(port, 4, () => `stream-${'c'.repeat(32)}`)
    const opened = await manager.open({
      input: 'https://www.youtube.com/watch?v=abcdefghijk',
      platform: 'youtube',
      quality: '1080p',
      excludeVideoCodecs: ['av1'],
    })
    expect(opened.phase).toBe('ready')
    expect(f.port.resolve).toHaveBeenCalledWith(
      'https://www.youtube.com/watch?v=abcdefghijk',
      'youtube',
      opened.id,
      '1080p',
      undefined,
      undefined,
      undefined,
      ['av1'],
    )

    // Invalid codec exclusions are rejected strictly.
    await expect(manager.open({
      input: 'https://www.youtube.com/watch?v=abcdefghijk',
      platform: 'youtube',
      excludeVideoCodecs: ['h264' as unknown as 'av1'],
    })).rejects.toMatchObject({ code: 'invalid-arguments' })
    await expect(manager.restart(opened.id, { excludeVideoCodecs: ['hevc' as unknown as 'av1'] }))
      .rejects.toMatchObject({ code: 'invalid-arguments' })

    // Restart merges newly excluded codec (`vp9`) onto stored exclusion (`av1`).
    await manager.restart(opened.id, { excludeVideoCodecs: ['vp9'] })
    expect(f.port.restart).toHaveBeenCalledWith(opened.id, { excludeVideoCodecs: ['av1', 'vp9'] })

    // Same-URL bufferGeneration bump in BufferState updates view.bufferGeneration even when describe() is null.
    const beforeGen = manager.snapshot().sessions.find(s => s.id === opened.id)?.bufferGeneration
    describeNull = true
    const nextGen = (beforeGen ?? 1) + 5
    listener?.({
      role: opened.id,
      state: 'ready',
      seconds: 12,
      url: opened.stream!.url,
      stream: { quality: '301', videoCodec: undefined, bufferGeneration: nextGen },
    })
    expect(manager.snapshot().sessions.find(s => s.id === opened.id)).toMatchObject({
      bufferGeneration: nextGen,
      stream: { bufferGeneration: nextGen },
    })
    await manager.dispose()
    await f.manager.dispose()
  })

  it('coalesces pure progress ticks on a fixed window while publishing structural changes immediately and stopping on dispose', async () => {
    vi.useFakeTimers()
    try {
      const f = fixture()
      let bufferListener: ((state: import('./bufferManager').BufferState) => void) | undefined
      const port = {
        ...f.port,
        subscribe: vi.fn((cb: (state: import('./bufferManager').BufferState) => void) => {
          bufferListener = cb
          return () => { bufferListener = undefined }
        }),
      }
      const manager = new StreamSessions(port, 4, () => `stream-${'d'.repeat(32)}`, { progressCoalesceMs: 400 })
      const opened = await manager.open({ input: 'one' })
      const snapshots: import('./streamSessions').StreamSessionsSnapshot[] = []
      manager.subscribe(snap => snapshots.push(snap))
      snapshots.length = 0

      // First buffer state always publishes immediately.
      bufferListener?.({ role: opened.id, state: 'ready', seconds: 10, completeSegments: 5 })
      expect(snapshots).toHaveLength(1)

      // Continuous seconds/completeSegments ticks coalesce without extending the 400ms window indefinitely.
      vi.advanceTimersByTime(150)
      bufferListener?.({ role: opened.id, state: 'ready', seconds: 11, completeSegments: 6 })
      vi.advanceTimersByTime(150)
      bufferListener?.({ role: opened.id, state: 'ready', seconds: 12, completeSegments: 6 })
      expect(snapshots).toHaveLength(1)
      // Explicit snapshot() still reflects the freshest state immediately.
      expect(manager.snapshot().sessions[0]?.buffer?.seconds).toBe(12)

      // Fixed 400ms window started at t=150ms -> fires at t=550ms (250ms remaining), not extended by t=300ms tick.
      vi.advanceTimersByTime(249)
      expect(snapshots).toHaveLength(1)
      vi.advanceTimersByTime(1)
      expect(snapshots).toHaveLength(2)
      expect(snapshots[1]?.sessions[0]?.buffer).toMatchObject({ seconds: 12, completeSegments: 6 })

      // Structural state change (e.g. commercialBreak or reconnecting) flushes immediately and cancels pending timer.
      bufferListener?.({ role: opened.id, state: 'ready', seconds: 13, completeSegments: 7 })
      expect(snapshots).toHaveLength(2)
      bufferListener?.({ role: opened.id, state: 'reconnecting', seconds: 13, completeSegments: 7, reason: 'stall' })
      expect(snapshots).toHaveLength(3)
      expect(snapshots[2]?.sessions[0]?.buffer).toMatchObject({ state: 'reconnecting', reason: 'stall' })
      vi.advanceTimersByTime(500)
      expect(snapshots).toHaveLength(3)

      // Pending progress timer produces zero trailing publishes after dispose().
      bufferListener?.({ role: opened.id, state: 'reconnecting', seconds: 14, completeSegments: 7, reason: 'stall' })
      await manager.dispose()
      vi.advanceTimersByTime(1000)
      expect(snapshots).toHaveLength(3)
      await f.manager.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('validates and forwards compactStream through readOpenStream to acquisition.resolve', async () => {
    expect(readOpenStream({ input: '12345', platform: 'douyu', preferHighestQuality: false, compactStream: true })).toEqual({
      input: '12345',
      platform: 'douyu',
      preferHighestQuality: false,
      compactStream: true,
    })
    expect(() => readOpenStream({ input: '12345', compactStream: 'yes' })).toThrow(StreamSessionError)

    const f = fixture()
    const opened = await f.manager.open({ input: '12345', platform: 'douyu', preferHighestQuality: false, compactStream: true })
    expect(opened.phase).toBe('ready')
    expect(f.port.resolve).toHaveBeenCalledWith(
      '12345',
      'douyu',
      opened.id,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      true,
    )
    await f.manager.dispose()
  })

  it('validates retainSeconds strictly and forwards it across open, switchQuality, and restart', async () => {
    expect(readOpenStream({ input: '12345', retainSeconds: 300 })).toEqual({ input: '12345', retainSeconds: 300 })
    for (const invalid of [29, 601, 120.5, '180', Number.NaN, null]) {
      expect(() => readOpenStream({ input: '12345', retainSeconds: invalid })).toThrow(StreamSessionError)
    }

    const f = fixture()
    const opened = await f.manager.open({ input: '12345', platform: 'douyu', retainSeconds: 300 })
    expect(opened.phase).toBe('ready')
    expect(f.port.resolve).toHaveBeenCalledWith(
      '12345',
      'douyu',
      opened.id,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      300,
    )

    await f.manager.switchQuality(opened.id, 'hd', 60)
    expect(f.port.switchQuality).toHaveBeenCalledWith(opened.id, 'hd', 60)
    await expect(f.manager.switchQuality(opened.id, 'hd', 29)).rejects.toMatchObject({ code: 'invalid-arguments' })

    await f.manager.restart(opened.id, { retainSeconds: 600 })
    expect(f.port.restart).toHaveBeenCalledWith(opened.id, { retainSeconds: 600 })
    await expect(f.manager.restart(opened.id, { retainSeconds: 601 })).rejects.toMatchObject({ code: 'invalid-arguments' })
    await f.manager.dispose()
  })

  it.each([600, 30])('exposes retainSeconds on failed StreamSessionView and updates it to 180 on retry after initial resolve failure (%d -> 180)', async initialRetain => {
    const f = fixture()
    f.port.resolve.mockResolvedValueOnce({ ok: false, failure: { stage: 'http', code: 'not-live', message: '直播间未开播' } })
    const failed = await f.manager.open({ input: '12345', platform: 'douyu', retainSeconds: initialRetain })
    expect(failed).toMatchObject({ phase: 'failed', stream: null, retainSeconds: initialRetain })

    const retried = await f.manager.restart(failed.id, { retainSeconds: 180 })
    expect(retried).toMatchObject({ phase: 'ready', retainSeconds: 180 })
    expect(f.port.resolve).toHaveBeenLastCalledWith(
      '12345',
      'douyu',
      failed.id,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      180,
    )
    await f.manager.dispose()
  })
})
