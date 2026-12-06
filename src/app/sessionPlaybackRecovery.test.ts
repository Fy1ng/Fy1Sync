import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BufferState } from '../../electron/bufferManager'
import { apiClient } from './apiClient'
import { Session } from './session'
import { hlsLoader } from '../media/hlsController'
import type { FrameMeasureRequest, FrameMeasurement } from '../sync/frameHashSampler'
import { primeMediaElement } from '../test/setup'

const sessions: Session[] = []
const source = { kind: 'progressive' as const, url: '/test.mp4', input: 'test', label: '测试', loop: false, viaProxy: false }
const originalLoader = hlsLoader.load
const tick = async () => { for (let index = 0; index < 20; index++) await Promise.resolve() }

function hlsFixture() {
  const instances: FakeHls[] = []
  class FakeHls {
    static isSupported = () => true
    static Events = { MANIFEST_PARSED: 'manifest', LEVEL_LOADED: 'playlist', LEVEL_SWITCHING: 'switching',
      LEVEL_SWITCHED: 'switched', FRAG_CHANGED: 'changed', FRAG_LOADING: 'loading', FRAG_LOADED: 'loaded',
      FRAG_BUFFERED: 'buffered', ERROR: 'error' }
    static ErrorTypes = { NETWORK_ERROR: 'networkError', MEDIA_ERROR: 'mediaError' }
    handlers = new Map<string, (event: string, data: any) => void>()
    levels = []
    currentLevel = -1
    nextLevel = -1
    autoLevelEnabled = true
    liveSyncPosition = 90
    constructor() { instances.push(this) }
    on(event: string, handler: (event: string, data: any) => void) { this.handlers.set(event, handler) }
    emit(event: string, data: any = {}) { this.handlers.get(event)?.(event, data) }
    loadSource() {}
    attachMedia() {}
    destroy() {}
    startLoad() {}
    recoverMediaError() {}
  }
  hlsLoader.load = async () => ({ default: FakeHls }) as unknown as Awaited<ReturnType<typeof hlsLoader.load>>
  return instances
}

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(0) })
afterEach(() => {
  sessions.splice(0).forEach(session => session.dispose())
  hlsLoader.load = originalLoader
  vi.useRealTimers()
  vi.restoreAllMocks()
})

async function harness(options: { hls?: boolean; measureFrames?: (request: FrameMeasureRequest) => Promise<FrameMeasurement>; readingClock?: () => number } = {}) {
  let extraMono = 0
  const session = new Session({
    measureFrames: options.measureFrames,
    readingClock: options.readingClock,
    monotonicNow: () => performance.now() + extraMono,
  })
  sessions.push(session)
  for (const role of ['official', 'commentary'] as const) {
    await session.loadSource(role, { ...source, kind: options.hls ? 'hls' : 'progressive' })
    primeMediaElement(session.engine.element(role), { currentTime: 100 })
  }
  await session.setPlaying(true)
  const step = async (official = 0.5, commentary = 0.5) => {
    for (const role of ['official', 'commentary'] as const) {
      const video = session.engine.element(role)
      primeMediaElement(video, { currentTime: video.currentTime + (role === 'official' ? official : commentary) })
    }
    await vi.advanceTimersByTimeAsync(500)
    session.flush()
  }
  const stall = async () => { for (let i = 0; i < 4; i++) await step(0, 0.5) }
  const recover = async () => { await step(); await step() }
  await step()
  return { session, step, stall, recover, advanceMono: (ms: number) => { extraMono += ms } }
}

describe('playback recovery authorization', () => {
  it.each(['disabled', 'revoked'] as const)('only prompts after a stall when %s, without moving either picture', async mode => {
    const h = await harness()
    if (mode === 'revoked') { h.session.setAutoSyncEnabled(true); await h.session.applyOffset(0); await h.step() }
    const run = vi.spyOn(h.session.autoSync, 'run')
    const authorize = vi.spyOn(h.session.autoSync, 'authorize')
    const seek = vi.spyOn(h.session.engine, 'seek')
    await h.stall(); await h.recover()
    expect(h.session.flush().playbackRecovery).toEqual({ kind: 'stall', driftSeconds: 2 })
    expect(run).not.toHaveBeenCalled()
    expect(authorize).not.toHaveBeenCalled()
    expect(seek).not.toHaveBeenCalled()
    expect(h.session.engine.element('official').currentTime).toBe(mode === 'revoked' ? 102 : 101.5)
    expect(h.session.engine.element('commentary').currentTime).toBe(mode === 'revoked' ? 104 : 103.5)
    if (mode === 'revoked') expect(h.session.autoSync.autoApplyAuthorized).toBe(false)
  })

  it('runs once without reauthorizing and keeps the prompt after failure', async () => {
    const h = await harness()
    h.session.setAutoSyncEnabled(true)
    const authorize = vi.spyOn(h.session.autoSync, 'authorize')
    const run = vi.spyOn(h.session.autoSync, 'run')
    await h.stall(); await h.recover()
    for (let i = 0; i < 8; i++) await h.step()
    expect(run).toHaveBeenCalledTimes(1)
    expect(authorize).not.toHaveBeenCalled()
    expect(h.session.flush().playbackRecovery?.kind).toBe('stall')
    expect(h.session.autoSync.result?.failure).not.toBeNull()
  })

  it('shares the running gate with a simultaneous scheduler tick', async () => {
    let finish!: () => void
    const measureFrames = vi.fn(() => new Promise<FrameMeasurement>(resolve => {
      finish = () => resolve({ samples: { official: 0, commentary: 0 }, message: '画面匹配已取消' })
    }))
    const h = await harness({ measureFrames })
    h.session.setAutoSyncInterval(15)
    h.session.setAutoSyncEnabled(true)
    await h.stall(); await h.recover()
    expect(measureFrames).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(measureFrames).toHaveBeenCalledTimes(1)
    await h.session.applyOffset(0)
    expect(h.session.autoSync.autoApplyAuthorized).toBe(false)
    finish(); await tick()
    expect(h.session.flush().playbackRecovery).toBeNull()
  })

  it('coalesces recovery with a due scheduler tick even when failure is immediate', async () => {
    const h = await harness()
    h.session.setAutoSyncInterval(15)
    h.session.setAutoSyncEnabled(true)
    const run = vi.spyOn(h.session.autoSync, 'run')
    for (let i = 0; i < 24; i++) await h.step()
    await h.stall(); await h.recover()
    expect(run).toHaveBeenCalledTimes(1)
    expect(h.session.flush().playbackRecovery?.kind).toBe('stall')
    expect(h.session.flush().autoSync.nextRunInSeconds).toBe(15)
  })

  it.each(['offset', 'seek', 'source'] as const)('clears the prompt on manual %s', async action => {
    const h = await harness()
    await h.stall(); await h.recover()
    expect(h.session.flush().playbackRecovery).not.toBeNull()
    if (action === 'offset') await h.session.applyOffset(1)
    if (action === 'seek') await h.session.seekPlayback('official', -1)
    if (action === 'source') await h.session.loadSource('official', source)
    expect(h.session.flush().playbackRecovery).toBeNull()
  })

  it.each(['explicit', 'recovery'] as const)('clears the prompt after successful %s alignment', async mode => {
    const measureFrames = async (request: FrameMeasureRequest): Promise<FrameMeasurement> => {
      const residual = request.fresh ? 0 : 4 - request.appliedOffsetSeconds
      const total = request.appliedOffsetSeconds + residual
      return {
        samples: { official: 24, commentary: 24 },
        estimate: {
          status: 'ok',
          residualSeconds: residual,
          totalOffsetSeconds: total,
          direction: Math.abs(total) <= 0.1 ? 'none' : total > 0 ? 'official' : 'commentary',
          rewindSeconds: Math.abs(total) <= 0.1 ? 0 : Math.abs(total),
          confidence: 0.96,
          officialAnchorSpread: 0.01,
          commentaryAnchorSpread: 0.01,
          officialEvents: 24,
          commentaryEvents: 24,
        },
      }
    }
    const h = await harness({ measureFrames })
    vi.spyOn(h.session.autoSync as unknown as { sleep(ms: number): Promise<void> }, 'sleep').mockImplementation(async ms => {
      h.advanceMono(ms)
      for (const role of ['official', 'commentary'] as const) {
        const video = h.session.engine.element(role)
        primeMediaElement(video, { currentTime: video.currentTime + ms / 1000 * video.playbackRate })
      }
    })
    if (mode === 'recovery') h.session.setAutoSyncEnabled(true)
    const authorize = vi.spyOn(h.session.autoSync, 'authorize')
    await h.stall(); await h.recover()
    if (mode === 'explicit') expect(h.session.flush().playbackRecovery).not.toBeNull()
    const aligning = mode === 'explicit' ? h.session.syncNow() : null
    await vi.advanceTimersByTimeAsync(1000)
    const result = aligning ? await aligning : h.session.autoSync.result
    expect(result?.applied).toBe(true)
    expect(authorize).toHaveBeenCalledTimes(mode === 'explicit' ? 1 : 0)
    expect(h.session.flush().playbackRecovery).toBeNull()
    expect(h.session.flush().notices.some(notice => notice.text === '已自动对齐')).toBe(mode === 'explicit')
  })

  it.each(['pip', 'changing', 'seek', 'quality'] as const)('discards observation across %s and rebuilds its baseline', async mode => {
    const instances = hlsFixture()
    const h = await harness({ hls: true })
    const video = h.session.engine.element('official')
    let generation = 0
    if (mode === 'pip') h.session.setPresentationReduced(true)
    if (mode === 'changing') generation = h.session.beginSourceChange('official')
    if (mode === 'seek') Object.defineProperty(video, 'seeking', { configurable: true, value: true })
    if (mode === 'quality') instances[0]!.emit('switching')
    await h.stall()
    instances[0]!.emit('changed', { frag: { cc: 1 } })
    instances[0]!.emit('changed', { frag: { cc: 2 } })
    await h.step(0, 0.5)
    if (mode === 'pip') h.session.setPresentationReduced(false)
    if (mode === 'changing') h.session.endSourceChange('official', generation)
    if (mode === 'seek') Object.defineProperty(video, 'seeking', { configurable: true, value: false })
    if (mode === 'quality') instances[0]!.emit('switched', { level: 0 })
    await h.recover(); await h.step()
    expect(h.session.flush().playbackRecovery).toBeNull()
  })

  it('diagnoses a single playing source even when its peer is empty', async () => {
    const h = await harness()
    h.session.unloadSource('commentary')
    for (let i = 0; i < 5; i++) await h.step(0, 0)
    expect(h.session.flush().playbackDiagnostics.official).toMatchObject({ ongoing: true })
    expect(h.session.flush().playbackRecovery).toBeNull()
  })

  it('rebuilds the baseline even if a quality switch begins and ends between ticks', async () => {
    const instances = hlsFixture()
    const h = await harness({ hls: true })
    await h.stall()
    instances[0]!.emit('switching')
    instances[0]!.emit('switched', { level: 0 })
    await h.recover(); await h.step()
    expect(h.session.flush().playbackRecovery).toBeNull()
  })

  it('waits for stalled playback to recover before handling a content discontinuity', async () => {
    const instances = hlsFixture()
    const h = await harness({ hls: true })
    instances[0]!.emit('changed', { frag: { cc: 1 } })
    await h.stall()
    instances[0]!.emit('changed', { frag: { cc: 2 } })
    await h.step(0, 0.5)
    expect(h.session.flush().playbackRecovery).toBeNull()
    await h.recover()
    expect(h.session.flush().playbackRecovery).toEqual({ kind: 'reconnect', driftSeconds: null })
  })

  it('stops sampling on suspend and dispose', async () => {
    const h = await harness()
    h.session.suspend()
    const before = h.session.exportPlaybackDiagnostics()
    await vi.advanceTimersByTimeAsync(5000)
    expect(h.session.exportPlaybackDiagnostics()).toEqual(before)
    h.session.dispose()
    await vi.advanceTimersByTimeAsync(5000)
  })
})

describe('hls renderer evidence and continuity', () => {
  it('ignores initial, equal and decreasing cc; only increasing cc prompts', async () => {
    const instances = hlsFixture()
    const h = await harness({ hls: true })
    for (const cc of [4, 4, 3]) {
      instances[0]!.emit('changed', { frag: { cc } })
      await h.step()
      expect(h.session.flush().playbackRecovery).toBeNull()
    }
    instances[0]!.emit('changed', { frag: { cc: 5 } })
    await h.step()
    expect(h.session.flush().playbackRecovery).toEqual({ kind: 'reconnect', driftSeconds: null })
  })

  it('ignores continuity and telemetry from the previous attachment generation', async () => {
    const instances = hlsFixture()
    const h = await harness({ hls: true })
    const old = instances[0]!
    old.emit('changed', { frag: { cc: 1 } })
    await h.session.loadSource('official', source)
    primeMediaElement(h.session.engine.element('official'), { currentTime: 20 })
    await h.session.engine.element('official').play()
    old.emit('changed', { frag: { cc: 2 } })
    old.emit('playlist', { details: { live: true, fragments: [{ start: 0, duration: 999 }] } })
    old.emit('loading', { frag: { type: 'main', cc: 2, level: 0, sn: 1, start: 0, duration: 999 } })
    await h.step()
    expect(h.session.flush().playbackRecovery).toBeNull()
    expect(h.session.engine.playbackSample('official')).toMatchObject({ discontinuities: 0, playlistEnd: null, fragment: null })
  })

  it('records playlist edges and fragment elapsed phases without exporting requests', async () => {
    const instances = hlsFixture()
    const h = await harness({ hls: true })
    const player = instances[0]!
    const frag = { type: 'main', cc: 1, level: 0, sn: 1, start: 100, duration: 4, url: 'secret-url' }
    player.emit('playlist', { details: { live: true, fragments: [frag] } })
    player.emit('loading', { frag })
    await vi.advanceTimersByTimeAsync(200)
    player.emit('loaded', { frag })
    const loaded = h.session.engine.playbackSample('official')
    expect(loaded).toMatchObject({ playlistStart: 100, playlistEnd: 104,
      fragment: { phase: 'loaded', start: 100, end: 104 } })
    expect(loaded.fragment!.loadMs).toBeGreaterThanOrEqual(200)
    expect(loaded.fragment!.elapsedMs).toBe(0)
    player.emit('buffered', { frag })
    player.emit('loaded', { frag: { ...frag, sn: 0 } })
    expect(h.session.engine.playbackSample('official').fragment?.phase).toBe('buffered')
    await h.step()
    expect(JSON.stringify(h.session.exportPlaybackDiagnostics())).not.toContain('secret-url')
  })

  it('absorbs Twitch #EXT-X-DISCONTINUITY and suppresses silent autoSync during a live commercial break', async () => {
    const instances = hlsFixture()
    let receiveBuffer!: (state: BufferState) => void
    vi.spyOn(apiClient, 'subscribeBuffer').mockImplementation(listener => {
      receiveBuffer = listener
      return () => {}
    })
    const measureFrames = vi.fn(async (): Promise<FrameMeasurement> => ({
      samples: { official: 24, commentary: 24 },
      estimate: {
        status: 'ok', residualSeconds: 1, totalOffsetSeconds: 1, direction: 'official', rewindSeconds: 1,
        confidence: 0.95, officialAnchorSpread: 0.01, commentaryAnchorSpread: 0.01, officialEvents: 24, commentaryEvents: 24,
      },
    }))
    const session = new Session({ measureFrames })
    sessions.push(session)
    await session.loadSource('official', {
      ...source,
      kind: 'hls',
      platform: 'twitch',
      url: 'app://app/buffer/s/official/index.m3u8',
    })
    await session.loadSource('commentary', { ...source, kind: 'hls' })
    for (const role of ['official', 'commentary'] as const) {
      primeMediaElement(session.engine.element(role), {
        duration: Infinity, seekableStart: 0, seekableEnd: 120, currentTime: 100,
      })
    }
    await session.setPlaying(true)
    session.setAutoSyncEnabled(true)

    const step = async () => {
      for (const role of ['official', 'commentary'] as const) {
        const video = session.engine.element(role)
        primeMediaElement(video, { duration: Infinity, seekableStart: 0, seekableEnd: 120, currentTime: video.currentTime + 0.5 })
      }
      await vi.advanceTimersByTimeAsync(500)
      session.flush()
    }
    await step()

    receiveBuffer({
      role: 'official',
      state: 'ready',
      seconds: 30,
      commercialBreak: { live: true, ranges: [[5, 30]] },
    })

    instances[0]!.emit('changed', { frag: { cc: 1 } })
    await step()
    instances[0]!.emit('changed', { frag: { cc: 2 } })
    await step()
    instances[0]!.emit('changed', { frag: { cc: 3 } })
    await step()

    expect(session.flush().playbackRecovery).toBeNull()
    const silent = await session.autoSync.run({ official: 0, commentary: 0 }, 'silent')
    expect(silent.failure?.kind).toBe('not-ready')
    expect(measureFrames).not.toHaveBeenCalled()
  })
})

describe('reconnect live-lag catch-up and anti-ratchet protection', () => {
  async function liveReconnectHarness(options: {
    officialPos?: number
    commentaryPos?: number
    officialEnd?: number
    commentaryEnd?: number
    naturalDelaySeconds?: number
    commentaryVod?: boolean
    measureFrames?: (request: FrameMeasureRequest) => Promise<FrameMeasurement>
  } = {}) {
    const instances = hlsFixture()
    let receiveBuffer!: (state: BufferState) => void
    vi.spyOn(apiClient, 'subscribeBuffer').mockImplementation(listener => {
      receiveBuffer = listener
      return () => {}
    })
    const officialEnd = { value: options.officialEnd ?? 200 }
    const commentaryEnd = { value: options.commentaryEnd ?? 150 }
    const naturalDelay = options.naturalDelaySeconds ?? 6
    const officialZeroAt = officialEnd.value
    const commentaryZeroAt = commentaryEnd.value + naturalDelay
    let mono = 10_000
    const defaultMeasure = vi.fn(async (req: FrameMeasureRequest): Promise<FrameMeasurement> => {
      const oTime = session.engine.element('official').currentTime
      const cTime = session.engine.element('commentary').currentTime
      const residual = (oTime - officialZeroAt) - (cTime - commentaryZeroAt)
      const total = req.appliedOffsetSeconds + residual
      return {
        samples: { official: 24, commentary: 24 },
        estimate: {
          status: 'ok',
          residualSeconds: Math.round(residual * 1000) / 1000,
          totalOffsetSeconds: Math.round(total * 1000) / 1000,
          direction: total > 0.1 ? 'official' : total < -0.1 ? 'commentary' : 'none',
          rewindSeconds: Math.abs(total),
          confidence: 0.95,
          officialAnchorSpread: 0.01,
          commentaryAnchorSpread: 0.01,
          officialEvents: 24,
          commentaryEvents: 24,
        },
      }
    })
    const measureFrames = options.measureFrames ?? defaultMeasure
    const session = new Session({
      measureFrames,
      monotonicNow: () => mono,
      readingClock: () => mono,
    })
    sessions.push(session)
    await session.loadSource('official', {
      ...source,
      kind: 'hls',
      platform: 'twitch',
      url: 'app://app/buffer/s/official/index.m3u8',
      bufferGeneration: 1,
    })
    await session.loadSource('commentary', {
      ...source,
      kind: options.commentaryVod ? 'progressive' : 'hls',
      platform: options.commentaryVod ? undefined : 'douyu',
      url: options.commentaryVod ? '/vod.mp4' : 'app://app/buffer/s/commentary/index.m3u8',
      bufferGeneration: options.commentaryVod ? undefined : 1,
    })
    const setLive = (role: 'official' | 'commentary', current: number, end: number) => {
      const video = session.engine.element(role)
      Object.defineProperty(video, 'videoWidth', { configurable: true, value: 1920 })
      Object.defineProperty(video, 'videoHeight', { configurable: true, value: 1080 })
      if (role === 'commentary' && options.commentaryVod) {
        primeMediaElement(video, { duration: 600, seekableStart: 0, seekableEnd: 600, currentTime: current })
      } else {
        primeMediaElement(video, { duration: Infinity, seekableStart: Math.max(0, end - 180), seekableEnd: end, currentTime: current })
      }
    }
    setLive('official', options.officialPos ?? 197, officialEnd.value)
    setLive('commentary', options.commentaryPos ?? 147, commentaryEnd.value)
    receiveBuffer({ role: 'official', state: 'ready', seconds: 120, url: 'app://app/buffer/s/official/index.m3u8' })
    if (!options.commentaryVod) {
      receiveBuffer({ role: 'commentary', state: 'ready', seconds: 120, url: 'app://app/buffer/s/commentary/index.m3u8' })
    }
    await session.setPlaying(true)
    vi.spyOn(session.autoSync as unknown as { sleep(ms: number): Promise<void> }, 'sleep').mockImplementation(async ms => {
      const dt = ms / 1000
      mono += ms
      officialEnd.value += dt
      commentaryEnd.value += dt
      for (const role of ['official', 'commentary'] as const) {
        const video = session.engine.element(role)
        const nextPos = video.currentTime + dt * video.playbackRate
        setLive(role, nextPos, role === 'official' ? officialEnd.value : commentaryEnd.value)
      }
    })
    const step = async (oAdvance = 0.5, cAdvance = 0.5, oEdgeAdvance = 0.5, cEdgeAdvance = 0.5) => {
      const slices = 5
      for (let i = 0; i < slices; i += 1) {
        mono += 100
        officialEnd.value += oEdgeAdvance / slices
        commentaryEnd.value += cEdgeAdvance / slices
        setLive('official', session.engine.element('official').currentTime + oAdvance / slices, officialEnd.value)
        setLive('commentary', session.engine.element('commentary').currentTime + cAdvance / slices, commentaryEnd.value)
        await vi.advanceTimersByTimeAsync(100)
      }
      await tick()
      session.flush()
    }
    await step()
    return { session, instances, receiveBuffer, officialEnd, commentaryEnd, setLive, step, measureFrames }
  }

  it('catches up repeated Douyu buffer reconnects + #EXT-X-DISCONTINUITY without ratcheting official offset', async () => {
    // Local HLS buffers use a 4.5 s safe live margin (200 - 4.5 = 195.5, 150 - 4.5 = 145.5).
    const h = await liveReconnectHarness({ officialPos: 195.5, commentaryPos: 145.5, naturalDelaySeconds: 6 })
    h.instances[1]!.emit('changed', { frag: { cc: 0 } })
    await h.step()
    h.session.setAutoSyncEnabled(true)
    const initial = await h.session.syncNow()
    expect(initial.phase).toBe('done')
    expect(h.session.flush().appliedRewind.official).toBeCloseTo(6, 1)
    expect(h.session.flush().appliedRewind.commentary).toBe(0)

    const runSpy = vi.spyOn(h.session.autoSync, 'run')
    let cc = 0
    // Simulate 3 repeated Douyu stalls/reconnects of 8 s each spaced 15 s apart (normal playback between episodes).
    for (let round = 0; round < 3; round += 1) {
      for (let t = 0; t < 30; t += 1) await h.step()
      runSpy.mockClear()
      // Douyu buffer enters reconnecting; live edges advance 8 s while commentary stays stuck.
      h.receiveBuffer({ role: 'commentary', state: 'reconnecting', seconds: 120, url: 'app://app/buffer/s/commentary/index.m3u8' })
      h.officialEnd.value += 8
      h.commentaryEnd.value += 8
      h.setLive('official', h.session.engine.element('official').currentTime + 8, h.officialEnd.value)
      h.setLive('commentary', h.session.engine.element('commentary').currentTime, h.commentaryEnd.value)

      // Same-URL buffer recovers to ready -> unified reconnect episode catches up commentary and realigns once.
      h.receiveBuffer({ role: 'commentary', state: 'ready', seconds: 128, url: 'app://app/buffer/s/commentary/index.m3u8' })
      await tick()
      // Trailing #EXT-X-DISCONTINUITY arrives shortly after -> joins same episode, no duplicate realign!
      cc += 1
      h.instances[1]!.emit('changed', { frag: { cc } })
      await h.step()
      await tick()

      const snap = h.session.flush()
      // Official rewind stays ~6 s across all 3 rounds instead of ratcheting 6 -> 14 -> 22 -> 30!
      expect(snap.appliedRewind.official).toBeCloseTo(6, 1)
      expect(snap.appliedRewind.commentary).toBe(0)
      const cTarget = h.session.roleLiveTarget('commentary')!
      expect(Math.abs(cTarget - h.session.engine.element('commentary').currentTime)).toBeLessThanOrEqual(1.6)
      expect(runSpy).toHaveBeenCalledTimes(1)
    }
  })

  it('does not swallow an HLS discontinuity that arrives while autoSync is running', async () => {
    let resolveMeasure!: (m: FrameMeasurement) => void
    const measureFrames = vi.fn(() => new Promise<FrameMeasurement>(resolve => { resolveMeasure = resolve }))
    const h = await liveReconnectHarness({ officialPos: 195.5, commentaryPos: 145.5, measureFrames })
    // Establish initial HLS continuity counter cc=0 so the next cc=1 increments discontinuities.
    h.instances[1]!.emit('changed', { frag: { cc: 0 } })
    await h.step()
    h.session.setAutoSyncEnabled(false)

    // Start manual syncNow (autoSync is now running).
    const syncPromise = h.session.syncNow()
    await tick()
    expect(h.session.autoSync.isRunning).toBe(true)

    // Commentary crosses #EXT-X-DISCONTINUITY and lags 10 s behind its live edge during autoSync.
    h.commentaryEnd.value += 10
    h.setLive('commentary', h.session.engine.element('commentary').currentTime, h.commentaryEnd.value)
    h.instances[1]!.emit('changed', { frag: { cc: 1 } })
    await h.step(0.5, 0.5, 0.5, 0.5)

    // Finish autoSync (which calls resetPlaybackObservation in onPhaseChange).
    resolveMeasure({ samples: { official: 0, commentary: 0 }, message: '暂未匹配' })
    await syncPromise
    await tick()

    // On the next observation tick, the armed discontinuity episode MUST still catch commentary up!
    await h.step()
    await tick()
    const cTarget = h.session.roleLiveTarget('commentary')!
    expect(cTarget - h.session.engine.element('commentary').currentTime).toBeLessThanOrEqual(1.6)
  })

  it('preserves deliberate applied rewind during reconnect catch-up and settles keyframe overshoot honestly', async () => {
    const h = await liveReconnectHarness({ officialPos: 195.5, commentaryPos: 145.5, naturalDelaySeconds: 10 })
    h.session.setAutoSyncEnabled(false)
    await h.session.applyOffset(10)
    // Let the 2 s post-seek manual settle watch finish with normal playback.
    for (let t = 0; t < 5; t += 1) await h.step()
    expect(h.session.flush().appliedRewind.official).toBeCloseTo(10, 1)

    // Official suffers an 8 s buffer reconnect lag on top of its 10 s deliberate rewind (18 s total behind live target).
    h.receiveBuffer({ role: 'official', state: 'reconnecting', seconds: 120, url: 'app://app/buffer/s/official/index.m3u8' })
    h.officialEnd.value += 8
    h.commentaryEnd.value += 8
    h.setLive('official', h.session.engine.element('official').currentTime, h.officialEnd.value)
    h.setLive('commentary', h.session.engine.element('commentary').currentTime + 8, h.commentaryEnd.value)
    // Simulate keyframe snapping landing 2 s past the target (at liveTarget - 8 instead of liveTarget - 10).
    const origSeek = h.session.engine.seek.bind(h.session.engine)
    vi.spyOn(h.session.engine, 'seek').mockImplementationOnce(async (role, target, opts) => {
      return origSeek(role, target + 2, opts)
    })

    h.receiveBuffer({ role: 'official', state: 'ready', seconds: 128, url: 'app://app/buffer/s/official/index.m3u8' })
    await tick()

    const snap = h.session.flush()
    // Official absorbed the 8 s unplanned lag + 2 s keyframe overshoot -> applied.official settles honestly to ~8 s,
    // without polluting applied.commentary!
    expect(snap.appliedRewind.official).toBeCloseTo(8, 1)
    expect(snap.appliedRewind.commentary).toBe(0)
    const oTarget = h.session.roleLiveTarget('official')!
    expect(oTarget - h.session.engine.element('official').currentTime).toBeCloseTo(8, 1)
  })

  it('preserves intentional user pause and linked-rewind lag across reconnects and VOD/paused/commercial guards', async () => {
    const h = await liveReconnectHarness({ officialPos: 195.5, commentaryPos: 145.5, naturalDelaySeconds: 6 })
    h.session.setAutoSyncEnabled(false)

    // 1. User pauses both streams for 12 s while live edges advance, then resumes.
    await h.session.setPlaying(false)
    h.officialEnd.value += 12
    h.commentaryEnd.value += 12
    h.setLive('official', h.session.engine.element('official').currentTime, h.officialEnd.value)
    h.setLive('commentary', h.session.engine.element('commentary').currentTime, h.commentaryEnd.value)
    await h.session.setPlaying(true)
    const afterResumeC = h.session.engine.element('commentary').currentTime

    // Commentary reconnects WITHOUT extra lag beyond the 12 s deliberate pause -> must NOT jump forward!
    h.receiveBuffer({ role: 'commentary', state: 'reconnecting', seconds: 120, url: 'app://app/buffer/s/commentary/index.m3u8' })
    h.receiveBuffer({ role: 'commentary', state: 'ready', seconds: 120, url: 'app://app/buffer/s/commentary/index.m3u8' })
    await tick()
    expect(h.session.engine.element('commentary').currentTime).toBeCloseTo(afterResumeC, 1)

    // 2. Linked backward seek (-15 s) also stays protected across subsequent reconnects.
    await h.session.seekLinkedPlayback(-15)
    for (let t = 0; t < 30; t += 1) await h.step()
    const afterLinkedC = h.session.engine.element('commentary').currentTime
    h.receiveBuffer({ role: 'commentary', state: 'reconnecting', seconds: 120, url: 'app://app/buffer/s/commentary/index.m3u8' })
    h.receiveBuffer({ role: 'commentary', state: 'ready', seconds: 120, url: 'app://app/buffer/s/commentary/index.m3u8' })
    await tick()
    expect(h.session.engine.element('commentary').currentTime).toBeCloseTo(afterLinkedC, 1)

    // 3. Paused state never runs reconnect catch-up.
    await h.session.setPlaying(false)
    await vi.advanceTimersByTimeAsync(15_000)
    h.commentaryEnd.value += 10
    h.setLive('commentary', h.session.engine.element('commentary').currentTime, h.commentaryEnd.value)
    const pausedPos = h.session.engine.element('commentary').currentTime
    h.receiveBuffer({ role: 'commentary', state: 'reconnecting', seconds: 120, url: 'app://app/buffer/s/commentary/index.m3u8' })
    h.receiveBuffer({ role: 'commentary', state: 'ready', seconds: 120, url: 'app://app/buffer/s/commentary/index.m3u8' })
    await tick()
    expect(h.session.engine.element('commentary').currentTime).toBe(pausedPos)

    // 4. Twitch commercialBreak never triggers reconnect catch-up.
    await h.session.setPlaying(true)
    for (let t = 0; t < 30; t += 1) await h.step()
    h.officialEnd.value += 10
    const adPos = h.session.engine.element('official').currentTime
    h.setLive('official', adPos, h.officialEnd.value)
    h.receiveBuffer({
      role: 'official',
      state: 'reconnecting',
      seconds: 120,
      url: 'app://app/buffer/s/official/index.m3u8',
      commercialBreak: { live: true, ranges: [[100, 130]] },
    })
    h.receiveBuffer({
      role: 'official',
      state: 'ready',
      seconds: 130,
      url: 'app://app/buffer/s/official/index.m3u8',
      commercialBreak: { live: true, ranges: [[100, 130]] },
    })
    await tick()
    expect(h.session.engine.element('official').currentTime).toBe(adPos)

    // 5. VOD streams are never touched by reconnect catch-up even when a real discontinuity increments cc.
    const vodH = await liveReconnectHarness({ officialPos: 195.5, commentaryPos: 100, commentaryVod: true })
    const vodVideo = vodH.session.engine.element('commentary')
    const vodPos = vodVideo.currentTime
    vodH.instances[0]!.emit('changed', { frag: { cc: 0 } })
    await vodH.step()
    vodH.instances[0]!.emit('changed', { frag: { cc: 1 } })
    await vodH.step()
    expect(vodVideo.currentTime).toBeCloseTo(vodPos + 1.0, 1)

    // 6. DVR seekableStart moving past protected rewind/intentional-lag target must NOT push playhead forward.
    const dvrH = await liveReconnectHarness({ officialPos: 195.5, commentaryPos: 145.5, naturalDelaySeconds: 10 })
    dvrH.session.setAutoSyncEnabled(false)
    await dvrH.session.applyOffset(10)
    for (let t = 0; t < 5; t += 1) await dvrH.step()
    const oVideo = dvrH.session.engine.element('official')
    primeMediaElement(oVideo, { duration: Infinity, seekableStart: 193, seekableEnd: 204.5, currentTime: 180 })
    dvrH.receiveBuffer({ role: 'official', state: 'reconnecting', seconds: 10, url: 'app://app/buffer/s/official/index.m3u8' })
    dvrH.receiveBuffer({ role: 'official', state: 'ready', seconds: 10, url: 'app://app/buffer/s/official/index.m3u8' })
    await tick()
    expect(oVideo.currentTime).toBe(180)
    expect(dvrH.session.flush().appliedRewind.official).toBeCloseTo(10, 1)
  })

  it('aborts reconnect catch-up wait and hands off cleanly when manual syncNow interrupts mid-seek or mid-wait', async () => {
    const h = await liveReconnectHarness({ officialPos: 197, commentaryPos: 147, naturalDelaySeconds: 6 })
    h.session.setAutoSyncEnabled(true)

    // Case 1: Interrupt while reconnect catch-up seek is in flight.
    let finishCatchupSeek!: () => void
    const origSeek = h.session.engine.seek.bind(h.session.engine)
    vi.spyOn(h.session.engine, 'seek').mockImplementationOnce(async (role, target, opts) => {
      await new Promise<void>(resolve => { finishCatchupSeek = resolve })
      return origSeek(role, target, opts)
    })

    h.receiveBuffer({ role: 'commentary', state: 'reconnecting', seconds: 120, url: 'app://app/buffer/s/commentary/index.m3u8' })
    h.commentaryEnd.value += 10
    h.setLive('commentary', h.session.engine.element('commentary').currentTime, h.commentaryEnd.value)
    h.receiveBuffer({ role: 'commentary', state: 'ready', seconds: 130, url: 'app://app/buffer/s/commentary/index.m3u8' })
    await tick()
    expect(finishCatchupSeek).toBeDefined()

    // Trigger manual syncNow while the catch-up seek is still unresolved.
    const manualSync = h.session.syncNow()
    finishCatchupSeek()
    const manualResult = await manualSync
    expect(manualResult.phase).toBe('done')
    expect(manualResult.failure).toBeNull()

    // Case 2: Interrupt during post-seek readiness wait (readyState < 3) must NOT block 5 s or fail with not-ready.
    for (let t = 0; t < 30; t += 1) await h.step()
    const cVideo = h.session.engine.element('commentary')
    vi.spyOn(h.session.engine, 'seek').mockImplementationOnce(async (role, target, opts) => {
      const res = await origSeek(role, target, opts)
      Object.defineProperty(cVideo, 'readyState', { configurable: true, value: 2 })
      return res
    })
    h.receiveBuffer({ role: 'commentary', state: 'reconnecting', seconds: 120, url: 'app://app/buffer/s/commentary/index.m3u8' })
    h.commentaryEnd.value += 10
    h.setLive('commentary', cVideo.currentTime, h.commentaryEnd.value)
    h.receiveBuffer({ role: 'commentary', state: 'ready', seconds: 130, url: 'app://app/buffer/s/commentary/index.m3u8' })
    await tick()
    expect(cVideo.readyState).toBe(2)

    // Restore readyState and immediately invoke manual syncNow (aborting waitForReconnectSyncReady synchronously).
    Object.defineProperty(cVideo, 'readyState', { configurable: true, value: 4 })
    const fastManual = await h.session.syncNow()
    expect(fastManual.phase).toBe('done')
    expect(fastManual.failure).toBeNull()
  })

  it('preserves live-lag absorption accounting when manual applyOffset(0) interrupts an in-flight auto absorption seek', async () => {
    const h = await liveReconnectHarness({ officialPos: 195.5, commentaryPos: 137.5, naturalDelaySeconds: 0 })
    // Official at safe live target (195.5); commentary lagged 8 s behind safe live target (145.5), applied={0,0}.
    let finishAutoSeek!: () => void
    const origSeek = h.session.engine.seek.bind(h.session.engine)
    vi.spyOn(h.session.engine, 'seek').mockImplementationOnce(async (role, target, opts) => {
      expect(role).toBe('commentary')
      await new Promise<void>(resolve => { finishAutoSeek = resolve })
      return origSeek(role, target, opts)
    })

    const autoPromise = h.session.syncNow()
    await tick()
    expect(finishAutoSeek).toBeDefined()

    // User triggers applyOffset(0) while commentary's +8 s live-lag absorption seek is in flight.
    const resetPromise = h.session.applyOffset(0)
    finishAutoSeek()
    const [autoRes, resetPlan] = await Promise.all([autoPromise, resetPromise])
    expect(autoRes.failure?.kind).toBe('cancelled')
    // Must NOT invent a fake +8 s rewind on official or hit buffer-limit!
    expect(resetPlan.limited).toBe(false)
    expect(h.session.flush().appliedRewind).toEqual({ official: 0, commentary: 0 })
  })

  it('does not swallow a discontinuity during autoSync seek, does not starve second armed role, and never double-realigns one episode', async () => {
    // 1. Discontinuity arriving on the seeking role while autoSync.isRunning && (sample.seeking || sample.paused)
    //    must NOT be swallowed and must catch up once autoSync finishes.
    let resolveSeek!: () => void
    const h = await liveReconnectHarness({ officialPos: 195.5, commentaryPos: 145.5, naturalDelaySeconds: -3 })
    h.instances[1]!.emit('changed', { frag: { cc: 0 } })
    await h.step()
    h.session.setAutoSyncEnabled(false)
    const origSeek = h.session.engine.seek.bind(h.session.engine)
    const origSample = h.session.engine.playbackSample.bind(h.session.engine)
    let pendingSeekBusy = false
    vi.spyOn(h.session.engine, 'playbackSample').mockImplementation(role => {
      const s = origSample(role)
      return pendingSeekBusy && role === 'commentary' ? { ...s, busy: true } : s
    })
    vi.spyOn(h.session.engine, 'seek').mockImplementationOnce(async (role, target, opts) => {
      expect(role).toBe('commentary')
      const video = h.session.engine.element('commentary')
      Object.defineProperty(video, 'seeking', { configurable: true, value: true })
      pendingSeekBusy = true
      await new Promise<void>(resolve => { resolveSeek = resolve })
      pendingSeekBusy = false
      Object.defineProperty(video, 'seeking', { configurable: true, value: false })
      return origSeek(role, target, opts)
    })
    const syncPromise = h.session.syncNow()
    await tick()
    expect(resolveSeek).toBeDefined()
    // Commentary gets #EXT-X-DISCONTINUITY while seeking during autoSync and lags 12 s behind live (official stays at live edge).
    h.commentaryEnd.value += 12
    h.setLive('commentary', h.session.engine.element('commentary').currentTime, h.commentaryEnd.value)
    h.instances[1]!.emit('changed', { frag: { cc: 1 } })
    await h.step(0, 0, 0, 0)
    resolveSeek()
    await syncPromise
    await tick()
    // Next tick must catch commentary up by all 12 s of unplanned lag while preserving its 3 s applied rewind!
    await h.step()
    await tick()
    const afterDiscontinuityLag = h.session.roleLiveTarget('commentary')!
      - h.session.engine.element('commentary').currentTime
      - h.session.flush().appliedRewind.commentary
    expect(afterDiscontinuityLag).toBeLessThanOrEqual(1.6)

    // 2. Armed official episode with 0 excess lag must NOT starve armed commentary episode with 8 s lag.
    let resolveGate!: (m: FrameMeasurement) => void
    const h2 = await liveReconnectHarness({
      officialPos: 195.5,
      commentaryPos: 145.5,
      naturalDelaySeconds: 0,
      measureFrames: vi.fn(() => new Promise<FrameMeasurement>(resolve => { resolveGate = resolve })),
    })
    h2.session.setAutoSyncEnabled(false)
    const gateSync = h2.session.syncNow()
    await tick()
    expect(h2.session.autoSync.isRunning).toBe(true)
    h2.receiveBuffer({ role: 'official', state: 'reconnecting', seconds: 120, url: 'app://app/buffer/s/official/index.m3u8' })
    h2.receiveBuffer({ role: 'commentary', state: 'reconnecting', seconds: 120, url: 'app://app/buffer/s/commentary/index.m3u8' })
    h2.commentaryEnd.value += 8
    h2.setLive('commentary', h2.session.engine.element('commentary').currentTime, h2.commentaryEnd.value)
    // Both 'ready' events arrive while autoSync is running -> both episodes arm without immediately running catch-up.
    h2.receiveBuffer({ role: 'official', state: 'ready', seconds: 120, url: 'app://app/buffer/s/official/index.m3u8' })
    h2.receiveBuffer({ role: 'commentary', state: 'ready', seconds: 128, url: 'app://app/buffer/s/commentary/index.m3u8' })
    resolveGate({ samples: { official: 0, commentary: 0 }, message: '暂未匹配' })
    await gateSync
    await tick()
    // observePlayback() visits official first (0 excess lag, no-op) and MUST continue to catch up commentary!
    await h2.step()
    await tick()
    expect(h2.session.roleLiveTarget('commentary')! - h2.session.engine.element('commentary').currentTime).toBeLessThanOrEqual(1.6)

    // 3. Same reconnect episode never launches a second executeSync(false) even if trailing discontinuity brings extra lag.
    for (let t = 0; t < 30; t += 1) await h.step()
    h.session.setAutoSyncEnabled(true)
    await h.session.syncNow()
    const runSpy = vi.spyOn(h.session.autoSync, 'run')
    h.receiveBuffer({ role: 'commentary', state: 'reconnecting', seconds: 120, url: 'app://app/buffer/s/commentary/index.m3u8' })
    h.officialEnd.value += 6
    h.commentaryEnd.value += 6
    h.setLive('official', h.session.engine.element('official').currentTime + 6, h.officialEnd.value)
    h.setLive('commentary', h.session.engine.element('commentary').currentTime, h.commentaryEnd.value)
    h.receiveBuffer({ role: 'commentary', state: 'ready', seconds: 126, url: 'app://app/buffer/s/commentary/index.m3u8' })
    await tick()
    expect(runSpy).toHaveBeenCalledTimes(1)
    // Trailing discontinuity 2 s later brings another 4 s GOP burst inside the same episode (attempt 2):
    // catch-up absorbs the burst, but must NOT launch a second executeSync(false)!
    for (let t = 0; t < 4; t += 1) await h.step()
    h.commentaryEnd.value += 4
    h.setLive('commentary', h.session.engine.element('commentary').currentTime, h.commentaryEnd.value)
    h.instances[1]!.emit('changed', { frag: { cc: 2 } })
    await h.step()
    await tick()
    expect(runSpy).toHaveBeenCalledTimes(1)

    // A 3rd discontinuity still inside the same 12 s episode window must NOT reset attempts (stays capped at 2)
    // and must NOT launch a second executeSync(false)!
    for (let t = 0; t < 4; t += 1) await h.step()
    const beforeThirdPos = h.session.engine.element('commentary').currentTime
    h.commentaryEnd.value += 4
    h.setLive('commentary', beforeThirdPos, h.commentaryEnd.value)
    h.instances[1]!.emit('changed', { frag: { cc: 3 } })
    await h.step(0, 0, 0, 0)
    await tick()
    expect(h.session.engine.element('commentary').currentTime).toBe(beforeThirdPos)
    expect(runSpy).toHaveBeenCalledTimes(1)

    // 4. First discontinuity with 0 lag triggers direct executeSync(false) and marks realignTriggered,
    //    so a follow-up laggy discontinuity within 12 s does not launch a second executeSync(false).
    for (let t = 0; t < 30; t += 1) await h.step()
    runSpy.mockClear()
    h.instances[1]!.emit('changed', { frag: { cc: 4 } })
    await h.step()
    await tick()
    expect(runSpy).toHaveBeenCalledTimes(1)
    for (let t = 0; t < 4; t += 1) await h.step()
    h.commentaryEnd.value += 5
    h.setLive('commentary', h.session.engine.element('commentary').currentTime, h.commentaryEnd.value)
    h.instances[1]!.emit('changed', { frag: { cc: 5 } })
    await h.step()
    await tick()
    expect(runSpy).toHaveBeenCalledTimes(1)
  })

  it('clears behindSeconds on playbackRecovery when commentary catches up down to shared peer lag', async () => {
    // Both streams share 5 s deliberate pause lag; commentary stalls an extra 6 s on reconnect.
    // After catch-up brings commentary back to the shared 5 s lag, recovery prompt must NOT show behindSeconds=5.
    const h = await liveReconnectHarness({ officialPos: 195.5, commentaryPos: 145.5, naturalDelaySeconds: 0 })
    h.instances[1]!.emit('changed', { frag: { cc: 0 } })
    await h.step()
    h.session.setAutoSyncEnabled(false)
    // Put both streams equally 5 s behind live edge (shared lag).
    await h.session.setPlaying(false)
    h.officialEnd.value += 5
    h.commentaryEnd.value += 5
    h.setLive('official', h.session.engine.element('official').currentTime, h.officialEnd.value)
    h.setLive('commentary', h.session.engine.element('commentary').currentTime, h.commentaryEnd.value)
    await h.session.setPlaying(true)
    // Commentary stalls another 6 s and crosses #EXT-X-DISCONTINUITY.
    h.officialEnd.value += 6
    h.commentaryEnd.value += 6
    h.setLive('official', h.session.engine.element('official').currentTime + 6, h.officialEnd.value)
    h.setLive('commentary', h.session.engine.element('commentary').currentTime, h.commentaryEnd.value)
    h.instances[1]!.emit('changed', { frag: { cc: 1 } })
    await h.step()
    await tick()
    // Recovery prompt stays visible (autoSync off), commentary caught up the 6 s differential lag,
    // and behindSeconds is cleared instead of showing the shared 5 s lag!
    expect(h.session.flush().playbackRecovery).toEqual({ kind: 'reconnect', driftSeconds: null })
  })
})
