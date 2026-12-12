import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BufferState } from '../../electron/bufferManager'
import type { SourceRole } from '../core/types'
import type { EngineState, MediaEngine, RoleState } from './mediaEngine'
import type { PlaybackStallSummary } from './playbackDiagnostics'
import {
  computeFrameIntervalP95,
  describeDecoderRuntime,
  describeRoleCodec,
  formatTelemetrySummaryText,
  parseDeclaredFpsFromLabel,
  PlaybackTelemetryCollector,
} from './playbackTelemetry'

interface MockVideoControl {
  element: HTMLVideoElement
  setTime: (time: number) => void
  setQuality: (total: number, dropped: number) => void
  setBuffered: (ranges: Array<[number, number]>) => void
  setPaused: (paused: boolean) => void
  setRate: (rate: number) => void
  setSize: (width: number, height: number) => void
  fireRvfc: (atMs: number, presentedFrames: number, mediaTime: number) => void
  rvfcRequestCount: () => number
  rvfcCancelCount: () => number
}

function makeMockVideo(options: { withRvfc?: boolean } = {}): MockVideoControl {
  const video = document.createElement('video')
  let currentTime = 10
  let paused = false
  let seeking = false
  let ended = false
  let readyState = 4
  let playbackRate = 1
  let videoWidth = 1920
  let videoHeight = 1080
  let totalVideoFrames = 0
  let droppedVideoFrames = 0
  let ranges: Array<[number, number]> = [[0, 14]]
  let nextHandle = 1
  let requested = 0
  let cancelled = 0
  let activeCallback: ((now: number, metadata: VideoFrameCallbackMetadata) => void) | null = null

  Object.defineProperties(video, {
    currentTime: { configurable: true, get: () => currentTime },
    paused: { configurable: true, get: () => paused },
    seeking: { configurable: true, get: () => seeking },
    ended: { configurable: true, get: () => ended },
    readyState: { configurable: true, get: () => readyState },
    playbackRate: { configurable: true, get: () => playbackRate },
    videoWidth: { configurable: true, get: () => videoWidth },
    videoHeight: { configurable: true, get: () => videoHeight },
    buffered: {
      configurable: true,
      get: () => ({
        length: ranges.length,
        start: (index: number) => ranges[index]![0],
        end: (index: number) => ranges[index]![1],
      }) as TimeRanges,
    },
    getVideoPlaybackQuality: {
      configurable: true,
      value: () => ({
        creationTime: 0,
        totalVideoFrames,
        droppedVideoFrames,
        corruptedVideoFrames: 0,
      }),
    },
  })

  if (options.withRvfc !== false) {
    Object.defineProperties(video, {
      requestVideoFrameCallback: {
        configurable: true,
        value: (cb: (now: number, metadata: VideoFrameCallbackMetadata) => void) => {
          requested += 1
          activeCallback = cb
          return nextHandle++
        },
      },
      cancelVideoFrameCallback: {
        configurable: true,
        value: () => {
          cancelled += 1
          activeCallback = null
        },
      },
    })
  } else {
    Object.defineProperty(video, 'requestVideoFrameCallback', { configurable: true, value: undefined })
  }

  return {
    element: video,
    setTime: (time) => { currentTime = time },
    setQuality: (total, dropped) => { totalVideoFrames = total; droppedVideoFrames = dropped },
    setBuffered: (next) => { ranges = next },
    setPaused: (value) => { paused = value },
    setRate: (rate) => { playbackRate = rate },
    setSize: (w, h) => { videoWidth = w; videoHeight = h },
    fireRvfc: (atMs, presentedFrames, mediaTime) => {
      const cb = activeCallback
      activeCallback = null
      cb?.(atMs, {
        presentationTime: atMs,
        expectedDisplayTime: atMs + 16.6,
        width: videoWidth,
        height: videoHeight,
        mediaTime,
        presentedFrames,
        processingDuration: 0.002,
      })
    },
    rvfcRequestCount: () => requested,
    rvfcCancelCount: () => cancelled,
  }
}

function makeRoleState(role: SourceRole, overrides: Partial<RoleState> = {}): RoleState {
  return {
    role,
    descriptor: {
      kind: 'hls',
      url: `app://app/buffer/sess/${role}/index.m3u8`,
      input: 'https://www.huya.com/660000',
      label: '虎牙 660000',
      loop: false,
      viaProxy: false,
      platform: 'huya',
      sourceQuality: '0',
      sourceQualities: [{ id: '0', label: '原画1080P60', videoCodec: 'hevc', hdr: true }],
      videoCodec: 'hevc',
    },
    status: 'ready',
    error: null,
    timebase: null,
    currentTime: 10,
    paused: false,
    buffering: false,
    seeking: false,
    bufferedEnd: 14,
    volume: 1,
    muted: false,
    quality: [],
    level: -1,
    autoLevel: -1,
    isLive: true,
    attachMode: 'hlsjs',
    livePosition: null,
    segmentDuration: 2,
    firstFrame: true,
    ...overrides,
  }
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('playbackTelemetry helpers', () => {
  it('parses explicit fps from quality labels without mistaking bitrates or heights', () => {
    expect(parseDeclaredFpsFromLabel('原画1080P60')).toBe(60)
    expect(parseDeclaredFpsFromLabel('1080p60')).toBe(60)
    expect(parseDeclaredFpsFromLabel('720p30')).toBe(30)
    expect(parseDeclaredFpsFromLabel('蓝光 60帧')).toBe(60)
    expect(parseDeclaredFpsFromLabel('蓝光4M')).toBeNull()
    expect(parseDeclaredFpsFromLabel('1080p')).toBeNull()
  })

  it('computes P95 frame intervals and describes decoder runtime modes accurately', () => {
    const intervals = [...Array.from({ length: 18 }, () => 16.6), 48.2, 52.0]
    expect(computeFrameIntervalP95(intervals)).toBe(48.2)
    expect(computeFrameIntervalP95([])).toBeNull()

    expect(describeDecoderRuntime(
      { mode: 'auto', effectiveMode: 'auto', restartRequired: false, forcedByCommandLine: false },
      { enabled: true, safeModeActive: false, persistedSafeMode: false, reason: null, forcedByCommandLine: false, recoveryPending: false, probing: false, probeTrigger: null, canRecover: false, canRestartToRecover: false },
    )).toEqual({ mode: 'hardware', label: '硬件加速（自动解码）', detail: null })

    expect(describeDecoderRuntime(
      { mode: 'software', effectiveMode: 'software', restartRequired: false, forcedByCommandLine: false },
      { enabled: true, safeModeActive: false, persistedSafeMode: false, reason: null, forcedByCommandLine: false, recoveryPending: false, probing: false, probeTrigger: null, canRecover: false, canRestartToRecover: false },
    )).toEqual({ mode: 'software-decoder', label: '软件解码', detail: null })

    expect(describeDecoderRuntime(
      null,
      { enabled: false, safeModeActive: true, persistedSafeMode: true, reason: 'gpu-crash', forcedByCommandLine: false, recoveryPending: false, probing: false, probeTrigger: null, canRecover: true, canRestartToRecover: true },
    ).mode).toBe('safe-mode')

    expect(describeDecoderRuntime(
      null,
      { enabled: false, safeModeActive: false, persistedSafeMode: false, reason: 'command-line', forcedByCommandLine: true, recoveryPending: false, probing: false, probeTrigger: null, canRecover: false, canRestartToRecover: false },
    ).mode).toBe('cli-disabled')
  })

  it('describes codec and HDR metadata without exposing stream URLs', () => {
    const state = makeRoleState('official')
    expect(describeRoleCodec(state)).toEqual({
      qualityLabel: '原画1080P60',
      declaredFps: 60,
      videoCodec: 'HEVC',
      audioCodec: 'AAC',
      hdr: true,
      attachMode: 'hlsjs',
    })
  })
})

describe('PlaybackTelemetryCollector', () => {
  it('starts zero rVFC loops while stopped and cancels them cleanly on stop()', () => {
    const official = makeMockVideo({ withRvfc: true })
    const commentary = makeMockVideo({ withRvfc: true })
    const engine: Pick<MediaEngine, 'element' | 'getState'> = {
      element: (role) => (role === 'official' ? official.element : commentary.element),
      getState: (): EngineState => ({ official: makeRoleState('official'), commentary: makeRoleState('commentary') }),
    }
    const collector = new PlaybackTelemetryCollector({
      getEngine: () => engine,
      getBuffers: () => ({ official: null, commentary: null }),
      getDiagnostics: () => ({ official: null, commentary: null }),
      readDecoderRuntime: async () => ({ mode: 'hardware', label: '硬件加速（自动解码）', detail: null }),
    })

    expect(official.rvfcRequestCount()).toBe(0)
    expect(commentary.rvfcRequestCount()).toBe(0)

    collector.start(() => {})
    expect(official.rvfcRequestCount()).toBe(1)
    expect(commentary.rvfcRequestCount()).toBe(1)

    collector.stop()
    expect(official.rvfcCancelCount()).toBe(1)
    expect(commentary.rvfcCancelCount()).toBe(1)
    expect(collector.isRunning).toBe(false)
  })

  it('measures rVFC FPS/P95, separates MSE from local DVR buffer, and drops FPS to 0 when frames freeze', () => {
    let clock = 1000
    const official = makeMockVideo({ withRvfc: true })
    const commentary = makeMockVideo({ withRvfc: true })
    official.setBuffered([[0, 13.5]])
    official.setTime(10.0)
    official.setQuality(600, 0)
    const buffers: Record<SourceRole, BufferState | null> = {
      official: { role: 'official', state: 'ready', seconds: 42.5, completeSegments: 21 },
      commentary: null,
    }
    const engine: Pick<MediaEngine, 'element' | 'getState'> = {
      element: (role) => (role === 'official' ? official.element : commentary.element),
      getState: (): EngineState => ({
        official: makeRoleState('official'),
        commentary: makeRoleState('commentary', { status: 'empty', descriptor: null }),
      }),
    }
    const collector = new PlaybackTelemetryCollector({
      getEngine: () => engine,
      getBuffers: () => buffers,
      getDiagnostics: () => ({ official: null, commentary: null }),
      readDecoderRuntime: async () => ({ mode: 'hardware', label: '硬件加速（自动解码）', detail: null }),
      now: () => clock,
    })

    collector.start(() => {})
    for (let i = 0; i <= 30; i += 1) {
      const at = 1000 + i * (1000 / 60)
      official.fireRvfc(at, i + 1, 10 + i / 60)
    }
    clock = 1500
    official.setTime(10.5)
    official.setQuality(630, 0)
    const snap = collector.sampleNow()
    expect(snap.roles.official.fpsSource).toBe('rvfc')
    expect(snap.roles.official.presentedFps).toBeGreaterThanOrEqual(59)
    expect(snap.roles.official.frameIntervalP95Ms).toBeCloseTo(16.7, 0)
    // MSE forward buffer (13.5 - 10.5 = 3.0s) is strictly separated from backend local DVR (42.5s).
    expect(snap.roles.official.mseBufferAheadSeconds).toBeCloseTo(3.0, 2)
    expect(snap.roles.official.dvrBufferSeconds).toBe(42.5)
    expect(snap.roles.official.dvrBufferPhase).toBe('ready')
    expect(snap.roles.official.smoothness.kind).toBe('smooth')

    // Freeze frames for > 1.2s while clock stays stuck: FPS must fall to 0 rather than staying at 60.
    clock = 3200
    const frozen = collector.sampleNow()
    expect(frozen.roles.official.presentedFps).toBe(0)
    expect(frozen.roles.official.smoothness.kind).toBe('media-stalled')

    collector.stop()
  })

  it('distinguishes 30fps zero-drop, 60fps dropping, and dual-role media stall via getVideoPlaybackQuality fallback', () => {
    let clock = 1000
    const official = makeMockVideo({ withRvfc: false })
    const commentary = makeMockVideo({ withRvfc: false })
    const officialState = makeRoleState('official', {
      descriptor: {
        kind: 'hls', url: 'app://app/buffer/s/official/index.m3u8', input: 'https://www.douyu.com/6979222',
        label: '斗鱼 6979222', loop: false, viaProxy: false, platform: 'douyu',
        sourceQuality: '4', sourceQualities: [{ id: '4', label: '蓝光4M' }],
      },
    })
    const commentaryState = makeRoleState('commentary', {
      descriptor: {
        kind: 'hls', url: 'app://app/buffer/s/commentary/index.m3u8', input: 'https://www.huya.com/660000',
        label: '虎牙 660000', loop: false, viaProxy: false, platform: 'huya',
        sourceQuality: '0', sourceQualities: [{ id: '0', label: '原画1080P60' }],
      },
    })
    const engine: Pick<MediaEngine, 'element' | 'getState'> = {
      element: (role) => (role === 'official' ? official.element : commentary.element),
      getState: (): EngineState => ({ official: officialState, commentary: commentaryState }),
    }
    const collector = new PlaybackTelemetryCollector({
      getEngine: () => engine,
      getBuffers: () => ({ official: null, commentary: null }),
      getDiagnostics: () => ({ official: null, commentary: null }),
      readDecoderRuntime: async () => ({ mode: 'hardware', label: '硬件加速（自动解码）', detail: null }),
      now: () => clock,
    })

    // T=1000 baseline
    official.setTime(10.0)
    official.setQuality(0, 0)
    commentary.setTime(20.0)
    commentary.setQuality(0, 0)
    collector.sampleNow()

    // T=2000: official is steady 30fps zero-drop; commentary is 60fps dropping 18/60 frames (30% drop rate).
    clock = 2000
    official.setTime(11.0)
    official.setQuality(30, 0)
    commentary.setTime(21.0)
    commentary.setQuality(60, 18)
    const snap1 = collector.sampleNow()
    expect(snap1.roles.official.fpsSource).toBe('quality')
    expect(snap1.roles.official.presentedFps).toBe(30)
    expect(snap1.roles.official.smoothness.kind).toBe('source-low-fps')
    expect(snap1.roles.commentary.fpsSource).toBe('quality')
    expect(snap1.roles.commentary.presentedFps).toBe(42)
    expect(snap1.roles.commentary.recentDropRate).toBeCloseTo(0.3, 2)
    expect(snap1.roles.commentary.smoothness.kind).toBe('frame-drops')

    // T=3000: both roles stall (media time stops advancing).
    clock = 3000
    official.setQuality(30, 0)
    commentary.setQuality(60, 18)
    const snap2 = collector.sampleNow()
    expect(snap2.roles.official.smoothness.kind).toBe('media-stalled')
    expect(snap2.roles.commentary.smoothness.kind).toBe('media-stalled')
  })

  it('sanitizes clipboard summary strictly so signed URLs, tokens, cookies and raw hostnames never leak', () => {
    const official = makeMockVideo({ withRvfc: false })
    const commentary = makeMockVideo({ withRvfc: false })
    const secretState = makeRoleState('official', {
      descriptor: {
        kind: 'progressive',
        url: 'https://cdn-secret.invalid/live/stream.flv?wsSecret=TOP_SECRET_TOKEN&Cookie=SESSION_COOKIE',
        input: 'https://private-origin.invalid/room?auth=SECRET_AUTH',
        label: 'https://private-origin.invalid/secret-label',
        loop: false,
        viaProxy: true,
        platform: 'direct',
        sourceQuality: 'custom',
        sourceQualities: [{ id: 'custom', label: 'https://leak.invalid/?token=BAD' }],
      },
    })
    const engine: Pick<MediaEngine, 'element' | 'getState'> = {
      element: (role) => (role === 'official' ? official.element : commentary.element),
      getState: (): EngineState => ({
        official: secretState,
        commentary: makeRoleState('commentary', { status: 'empty', descriptor: null }),
      }),
    }
    const stalls: Record<SourceRole, PlaybackStallSummary | null> = {
      official: { durationMs: 2500, category: 'fetch', hint: '播放器未收到新数据', ongoing: false },
      commentary: null,
    }
    const collector = new PlaybackTelemetryCollector({
      getEngine: () => engine,
      getBuffers: () => ({
        official: { role: 'official', state: 'reconnecting', seconds: 12.4, completeSegments: 6 },
        commentary: null,
      }),
      getDiagnostics: () => stalls,
      readDecoderRuntime: async () => ({ mode: 'safe-mode', label: '安全兼容模式（软件渲染）', detail: '已禁用硬件加速' }),
    })

    const summary = formatTelemetrySummaryText(collector.sampleNow())
    expect(summary).toContain('Fy1Sync 播放统计摘要')
    expect(summary).toContain('MSE 前向缓冲：4.0s')
    expect(summary).toContain('本地 DVR 缓冲：12.4s（重连中）')
    expect(summary).toContain('最近卡顿：拉流 · 2.5s')
    for (const forbidden of ['https://', 'cdn-secret', 'TOP_SECRET_TOKEN', 'SESSION_COOKIE', 'private-origin', 'SECRET_AUTH', 'leak.invalid', 'BAD']) {
      expect(summary).not.toContain(forbidden)
    }
  })

  it('blocks protocol-relative URLs, file paths and arbitrary upstream HLS NAME labels from HUD and clipboard', () => {
    const hlsLeakState = makeRoleState('official', {
      descriptor: {
        kind: 'hls',
        url: 'https://cdn.example/master.m3u8',
        input: 'https://cdn.example/master.m3u8',
        label: '直链',
        loop: false,
        viaProxy: false,
        platform: 'direct',
      },
      quality: [
        { level: -1, label: '自动' },
        { level: 0, label: '//cdn.example/live?sig=SECRET' },
        { level: 1, label: 'C:\\Users\\private\\stream.m3u8' },
      ],
      level: 0,
      autoLevel: 0,
    })
    expect(describeRoleCodec(hlsLeakState).qualityLabel).toBeNull()

    const autoLeakState = { ...hlsLeakState, level: -1, autoLevel: 0 }
    expect(describeRoleCodec(autoLeakState).qualityLabel).toBe('自动')

    const official = makeMockVideo({ withRvfc: false })
    const commentary = makeMockVideo({ withRvfc: false })
    const engine: Pick<MediaEngine, 'element' | 'getState'> = {
      element: (role) => (role === 'official' ? official.element : commentary.element),
      getState: (): EngineState => ({
        official: hlsLeakState,
        commentary: makeRoleState('commentary', { status: 'empty', descriptor: null }),
      }),
    }
    const collector = new PlaybackTelemetryCollector({
      getEngine: () => engine,
      getBuffers: () => ({ official: null, commentary: null }),
      getDiagnostics: () => ({ official: null, commentary: null }),
      readDecoderRuntime: async () => ({ mode: 'hardware', label: '硬件加速（自动解码）', detail: null }),
    })
    const summary = formatTelemetrySummaryText(collector.sampleNow())
    expect(summary).not.toContain('cdn.example')
    expect(summary).not.toContain('sig=SECRET')
    expect(summary).not.toContain('Users\\private')
  })

  it('prevents orphan intervals on synchronous stop() and ignores stale rVFC callbacks after restart', () => {
    vi.useFakeTimers()
    const capturedCallbacks: Array<(now: number, metadata: VideoFrameCallbackMetadata) => void> = []
    const official = makeMockVideo({ withRvfc: true })
    const commentary = makeMockVideo({ withRvfc: true })
    let nextHandle = 10
    const rvfcSpy = vi.fn((cb: (now: number, metadata: VideoFrameCallbackMetadata) => void) => {
      capturedCallbacks.push(cb)
      return nextHandle++
    })
    Object.defineProperty(official.element, 'requestVideoFrameCallback', { configurable: true, value: rvfcSpy })

    const engine: Pick<MediaEngine, 'element' | 'getState'> = {
      element: (role) => (role === 'official' ? official.element : commentary.element),
      getState: (): EngineState => ({ official: makeRoleState('official'), commentary: makeRoleState('commentary') }),
    }
    const collector = new PlaybackTelemetryCollector({
      getEngine: () => engine,
      getBuffers: () => ({ official: null, commentary: null }),
      getDiagnostics: () => ({ official: null, commentary: null }),
      readDecoderRuntime: async () => ({ mode: 'hardware', label: '硬件加速（自动解码）', detail: null }),
    })

    // Case 1: synchronous stop() inside the initial onSnapshot callback must not leave an active interval behind.
    let ticks = 0
    collector.start(() => {
      ticks += 1
      collector.stop()
    })
    vi.advanceTimersByTime(2000)
    expect(ticks).toBe(1)

    // Case 2: restart collector, then fire the stale rVFC callback from run #1 — it must not clobber or re-queue.
    collector.start(() => {})
    const countAfterRestart = rvfcSpy.mock.calls.length
    capturedCallbacks[0]?.(2000, {
      presentationTime: 2000, expectedDisplayTime: 2016, width: 1920, height: 1080,
      mediaTime: 10, presentedFrames: 1, processingDuration: 0.001,
    })
    expect(rvfcSpy.mock.calls.length).toBe(countAfterRestart)
    collector.stop()
  })

  it('resets windows across seek/reload revisions, reports waiting before first frame, and detects late collector ticks', () => {
    let clock = 1000
    let generation = 1
    let seekRevision = 0
    let nativeSeekRevision = 0
    const official = makeMockVideo({ withRvfc: false })
    const commentary = makeMockVideo({ withRvfc: false })
    official.setSize(0, 0)
    official.setTime(10)
    official.setQuality(0, 0)
    let officialState = makeRoleState('official', { firstFrame: false })
    const engine = {
      element: (role: SourceRole) => (role === 'official' ? official.element : commentary.element),
      getState: (): EngineState => ({
        official: officialState,
        commentary: makeRoleState('commentary', { status: 'empty', descriptor: null }),
      }),
      playbackRevisions: () => ({ generation, observationRevision: 0, discontinuities: 0, seekRevision, nativeSeekRevision }),
    }
    const collector = new PlaybackTelemetryCollector({
      getEngine: () => engine,
      getBuffers: () => ({ official: null, commentary: null }),
      getDiagnostics: () => ({ official: null, commentary: null }),
      readDecoderRuntime: async () => ({ mode: 'hardware', label: '硬件加速（自动解码）', detail: null }),
      now: () => clock,
    })

    // Metadata-only ready (even once videoWidth arrives) without first frame must not prematurely claim steady 30fps.
    official.setSize(1280, 720)
    officialState = makeRoleState('official', {
      firstFrame: false,
      descriptor: {
        kind: 'hls', url: 'app://app/buffer/s/official/index.m3u8', input: 'https://www.huya.com/660000',
        label: '虎牙 660000', loop: false, viaProxy: false, platform: 'huya',
        sourceQuality: '0', sourceQualities: [{ id: '0', label: '720p30', fps: 30 }],
      },
    })
    const awaiting = collector.sampleNow()
    expect(awaiting.roles.official.smoothness.kind).toBe('inactive')
    expect(awaiting.roles.official.smoothness.hint).toBe('等待首帧画面…')

    // Establish normal playback, then trigger a seek revision jump: first post-seek sample must reset baseline cleanly.
    officialState = makeRoleState('official', { firstFrame: true })
    official.setSize(1920, 1080)
    clock = 2000
    official.setTime(10)
    official.setQuality(60, 0)
    collector.sampleNow()
    clock = 3000
    official.setTime(11)
    official.setQuality(120, 0)
    expect(collector.sampleNow().roles.official.presentedFps).toBe(60)

    seekRevision += 1
    clock = 3500
    official.setTime(50)
    official.setQuality(120, 0)
    const afterSeek = collector.sampleNow()
    expect(afterSeek.roles.official.presentedFps).toBeNull()
    expect(afterSeek.roles.official.smoothness.kind).toBe('inactive')

    // Late collector timer (>= 1000ms late) must trigger thread-busy.
    clock = 5500
    official.setTime(52)
    official.setQuality(240, 0)
    expect(collector.sampleNow(1200).roles.official.smoothness.kind).toBe('thread-busy')

    // Same-URL reload (generation bump) resets windows cleanly.
    generation += 1
    clock = 6000
    official.setTime(1)
    official.setQuality(0, 0)
    expect(collector.sampleNow().roles.official.presentedFps).toBeNull()

    // Establish steady FPS again, then bump ONLY nativeSeekRevision (external DOM seek):
    // collector must still reset its window without counting the seek pause as frame drops.
    clock = 7000
    official.setTime(2)
    official.setQuality(60, 0)
    expect(collector.sampleNow().roles.official.presentedFps).toBe(60)

    nativeSeekRevision += 1
    clock = 7500
    official.setTime(20)
    official.setQuality(60, 0)
    const afterNativeSeek = collector.sampleNow()
    expect(afterNativeSeek.roles.official.presentedFps).toBeNull()
    expect(afterNativeSeek.roles.official.smoothness.kind).toBe('inactive')
  })

  it('resets quality counter window when a brief pause+resume occurs between 500ms polls', () => {
    vi.useFakeTimers()
    let clock = 1000
    const official = makeMockVideo({ withRvfc: false })
    const commentary = makeMockVideo({ withRvfc: false })
    official.setTime(10.0)
    official.setQuality(0, 0)
    const engine = {
      element: (role: SourceRole) => (role === 'official' ? official.element : commentary.element),
      getState: (): EngineState => ({
        official: makeRoleState('official', { firstFrame: true }),
        commentary: makeRoleState('commentary', { status: 'empty', descriptor: null }),
      }),
    }
    const collector = new PlaybackTelemetryCollector({
      getEngine: () => engine,
      getBuffers: () => ({ official: null, commentary: null }),
      getDiagnostics: () => ({ official: null, commentary: null }),
      readDecoderRuntime: async () => ({ mode: 'hardware', label: '硬件加速（自动解码）', detail: null }),
      now: () => clock,
    })

    collector.start(() => {})
    // Advance 500ms at normal 60fps.
    clock = 1500
    official.setTime(10.5)
    official.setQuality(30, 0)
    expect(collector.sampleNow().roles.official.presentedFps).toBe(60)

    // Brief 300ms pause + resume between polls (element is unpaused again by the next poll).
    official.element.dispatchEvent(new Event('pause'))
    clock = 2000
    official.setTime(10.7)
    official.setQuality(42, 0)
    const afterBriefPause = collector.sampleNow()
    expect(afterBriefPause.roles.official.presentedFps).toBeNull()
    expect(afterBriefPause.roles.official.smoothness.kind).not.toBe('frame-drops')

    collector.stop()
  })

  it('only surfaces recent stalls within 1 minute and reports elapsed time since recovery', () => {
    let wallClock = 1_700_000_000_000
    const official = makeMockVideo({ withRvfc: false })
    const commentary = makeMockVideo({ withRvfc: false })
    const engine: Pick<MediaEngine, 'element' | 'getState'> = {
      element: (role) => (role === 'official' ? official.element : commentary.element),
      getState: (): EngineState => ({
        official: makeRoleState('official'),
        commentary: makeRoleState('commentary', { status: 'empty', descriptor: null }),
      }),
    }
    let stall: PlaybackStallSummary | null = {
      durationMs: 2000,
      category: 'playback',
      hint: '已收到数据但画面未更新',
      ongoing: false,
      startedAt: wallClock - 2500,
      endedAt: wallClock - 500,
    }
    const collector = new PlaybackTelemetryCollector({
      getEngine: () => engine,
      getBuffers: () => ({ official: null, commentary: null }),
      getDiagnostics: () => ({ official: stall, commentary: null }),
      readDecoderRuntime: async () => ({ mode: 'hardware', label: '硬件加速（自动解码）', detail: null }),
      wallNow: () => wallClock,
    })

    // 0.5s ago -> "刚刚"
    const fresh = collector.sampleNow()
    expect(fresh.roles.official.lastStall).not.toBeNull()
    expect(fresh.roles.official.lastStallAgeMs).toBe(500)
    expect(formatTelemetrySummaryText(fresh)).toContain('最近卡顿：播放 · 2.0s · 刚刚 · 已收到数据但画面未更新')

    // 18s ago -> "18 秒前"
    wallClock += 17_500
    const eighteenSec = collector.sampleNow()
    expect(eighteenSec.roles.official.lastStallAgeMs).toBe(18_000)
    expect(formatTelemetrySummaryText(eighteenSec)).toContain('最近卡顿：播放 · 2.0s · 18 秒前 · 已收到数据但画面未更新')

    // Exactly 60s ago -> still within 1 minute
    wallClock += 42_000
    const sixtySec = collector.sampleNow()
    expect(sixtySec.roles.official.lastStall).not.toBeNull()
    expect(formatTelemetrySummaryText(sixtySec)).toContain('最近卡顿：播放 · 2.0s · 60 秒前')

    // 61s ago -> expired outside 1-minute window
    wallClock += 1000
    const expired = collector.sampleNow()
    expect(expired.roles.official.lastStall).toBeNull()
    expect(expired.roles.official.lastStallAgeMs).toBeNull()
    expect(formatTelemetrySummaryText(expired)).not.toContain('最近卡顿')

    // Ongoing stall is always kept regardless of start time
    stall = { durationMs: 4200, category: 'fetch', hint: '播放器未收到新数据', ongoing: true, startedAt: wallClock - 4200, endedAt: null }
    const ongoing = collector.sampleNow()
    expect(ongoing.roles.official.lastStall?.ongoing).toBe(true)
    expect(formatTelemetrySummaryText(ongoing)).toContain('最近卡顿：拉流 · 4.2s（尚未恢复） · 播放器未收到新数据')
  })

  it('reports local DVR low-latency active and fallback tags while omitting badges for regular streams', () => {
    const official = makeMockVideo({ withRvfc: false })
    const commentary = makeMockVideo({ withRvfc: false })
    let buffers: Record<'official' | 'commentary', BufferState | null> = {
      official: { role: 'official', state: 'ready', seconds: 42.0, completeSegments: 10, lowLatency: true, lowLatencyStatus: 'active' },
      commentary: { role: 'commentary', state: 'ready', seconds: 18.0, completeSegments: 9, lowLatencyStatus: 'fallback' },
    }
    const engine: Pick<MediaEngine, 'element' | 'getState'> = {
      element: (role) => (role === 'official' ? official.element : commentary.element),
      getState: (): EngineState => ({
        official: makeRoleState('official', { partTargetDuration: 0.5 }),
        commentary: makeRoleState('commentary'),
      }),
    }
    const collector = new PlaybackTelemetryCollector({
      getEngine: () => engine,
      getBuffers: () => buffers,
      getDiagnostics: () => ({ official: null, commentary: null }),
      readDecoderRuntime: async () => ({ mode: 'hardware', label: '硬件加速（自动解码）', detail: null }),
    })

    const snap1 = collector.sampleNow()
    expect(snap1.roles.official.dvrLowLatencyStatus).toBe('active')
    expect(snap1.roles.official.dvrPartTargetSeconds).toBe(0.5)
    expect(snap1.roles.commentary.dvrLowLatencyStatus).toBe('fallback')
    const text1 = formatTelemetrySummaryText(snap1)
    expect(text1).toContain('本地 DVR 缓冲：42.0s（就绪） · 低延迟 0.5s')
    expect(text1).toContain('本地 DVR 缓冲：18.0s（就绪） · 已回退常规')

    buffers = {
      official: { role: 'official', state: 'ready', seconds: 30.0, completeSegments: 15, lowLatencyStatus: 'unsupported-input' },
      commentary: { role: 'commentary', state: 'ready', seconds: 25.0, completeSegments: 12, lowLatencyStatus: 'unsupported-codec' },
    }
    const engine2: Pick<MediaEngine, 'element' | 'getState'> = {
      element: (role) => (role === 'official' ? official.element : commentary.element),
      getState: (): EngineState => ({
        official: makeRoleState('official'),
        commentary: makeRoleState('commentary'),
      }),
    }
    const collector2 = new PlaybackTelemetryCollector({
      getEngine: () => engine2,
      getBuffers: () => buffers,
      getDiagnostics: () => ({ official: null, commentary: null }),
      readDecoderRuntime: async () => ({ mode: 'hardware', label: '硬件加速（自动解码）', detail: null }),
    })
    const snap2 = collector2.sampleNow()
    expect(snap2.roles.official.dvrLowLatencyStatus).toBe('unsupported-input')
    expect(snap2.roles.commentary.dvrLowLatencyStatus).toBe('unsupported-codec')
    const text2 = formatTelemetrySummaryText(snap2)
    expect(text2).toContain('本地 DVR 缓冲：30.0s（就绪）\n')
    expect(text2).toContain('本地 DVR 缓冲：25.0s（就绪）\n')
    expect(text2).not.toContain('常规 ·')
  })

  it('suppresses compositor-skipped droppedFrames when a video is mounted in non-live .pip-parked and resets cleanly on unhide', () => {
    let clock = 1000
    const official = makeMockVideo({ withRvfc: false })
    const commentary = makeMockVideo({ withRvfc: false })
    const parked = document.createElement('span')
    parked.className = 'pip-parked'
    parked.appendChild(commentary.element)
    document.body.appendChild(parked)
    try {
      commentary.setQuality(600, 450)
      const engine: Pick<MediaEngine, 'element' | 'getState'> = {
        element: (role) => (role === 'official' ? official.element : commentary.element),
        getState: (): EngineState => ({ official: makeRoleState('official'), commentary: makeRoleState('commentary') }),
      }
      const collector = new PlaybackTelemetryCollector({
        getEngine: () => engine,
        getBuffers: () => ({ official: null, commentary: null }),
        getDiagnostics: () => ({ official: null, commentary: null }),
        readDecoderRuntime: async () => ({ mode: 'hardware', label: '硬件加速（自动解码）', detail: null }),
        now: () => clock,
      })

      const hiddenSnap = collector.sampleNow()
      expect(hiddenSnap.roles.commentary.droppedFrames).toBeNull()
      expect(hiddenSnap.roles.commentary.recentDroppedFrames).toBeNull()
      expect(hiddenSnap.roles.commentary.recentDropRate).toBeNull()

      // Unhide: first visible sample establishes baseline (450); summary must not display cumulative
      // hidden-period drops as recent drop rate before the visible window is established.
      parked.classList.add('is-live')
      clock = 2000
      const unhideBaseline = collector.sampleNow()
      expect(unhideBaseline.roles.commentary.droppedFrames).toBe(450)
      expect(unhideBaseline.roles.commentary.recentDroppedFrames).toBeNull()
      const unhideSummary = formatTelemetrySummaryText(unhideBaseline)
      expect(unhideSummary).toContain('450 / 600（近期丢帧率 —）')
      expect(unhideSummary).not.toContain('75.0%')

      clock = 3000
      commentary.setQuality(660, 450)
      const steadyVisible = collector.sampleNow()
      expect(steadyVisible.roles.commentary.recentDroppedFrames).toBe(0)
      expect(steadyVisible.roles.commentary.recentDropRate).toBe(0)
      expect(formatTelemetrySummaryText(steadyVisible)).toContain('450 / 660（近期丢帧率 0.0%）')
    } finally {
      parked.remove()
    }
  })

  it('reports dvrRetainSeconds in snapshots and summary text when BufferState carries retainSeconds', () => {
    const official = makeMockVideo({ withRvfc: false })
    const commentary = makeMockVideo({ withRvfc: false })
    const engine: Pick<MediaEngine, 'element' | 'getState'> = {
      element: (role) => (role === 'official' ? official.element : commentary.element),
      getState: (): EngineState => ({ official: makeRoleState('official'), commentary: makeRoleState('commentary') }),
    }
    const collector = new PlaybackTelemetryCollector({
      getEngine: () => engine,
      getBuffers: () => ({
        official: {
          role: 'official', state: 'ready', seconds: 45.0, retainSeconds: 300,
          completeSegments: 22, lowLatency: true, lowLatencyStatus: 'active',
        },
        commentary: { role: 'commentary', state: 'ready', seconds: 20.0, retainSeconds: 90, completeSegments: 10 },
      }),
      getDiagnostics: () => ({ official: null, commentary: null }),
      readDecoderRuntime: async () => ({ mode: 'hardware', label: '硬件加速（自动解码）', detail: null }),
    })
    const snap = collector.sampleNow()
    expect(snap.roles.official.dvrRetainSeconds).toBe(300)
    expect(snap.roles.commentary.dvrRetainSeconds).toBe(90)
    const summary = formatTelemetrySummaryText(snap)
    expect(summary).toContain('本地 DVR 缓冲：45.0s / 300s（就绪） · 低延迟')
    expect(summary).toContain('本地 DVR 缓冲：20.0s / 90s（就绪）')
  })
})
