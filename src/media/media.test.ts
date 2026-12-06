import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Loader, LoaderCallbacks, LoaderConfiguration, LoaderStats, PlaylistLoaderContext } from 'hls.js'

import type { MediaDescriptor, Timebase } from '../core/types'
import { attachMedia, computeHlsBufferLimits, hlsLoader, translateHlsError, type MediaError } from './hlsController'
import { MediaEngine } from './mediaEngine'
import { activeQualityLabel, AUTO_QUALITY, describeLevels } from './quality'
import {
  clampLiveUserSeek,
  clampSeek,
  isNearLiveEdge,
  lastSeekableRange,
  latencyBehindEdge,
  liveCatchupFloorSeconds,
  liveEdge,
  liveLagBehindTarget,
  liveSyncMarginSeconds,
  liveSyncTarget,
  liveTimelineEnd,
  nextLiveLagIndicatorState,
  planRewind,
  readTimebase,
  seekCeiling,
  seekFloor,
  seekReached,
  windowSeconds,
} from './timebase'

function ranges(...pairs: Array<[number, number]>): TimeRanges {
  return {
    length: pairs.length,
    start: (index: number) => pairs[index]?.[0] ?? 0,
    end: (index: number) => pairs[index]?.[1] ?? 0,
  } as TimeRanges
}

describe('lastSeekableRange', () => {
  it('returns null with no ranges', () => {
    expect(lastSeekableRange(ranges())).toBeNull()
  })

  it('uses the last range when the stream has gaps', () => {
    expect(lastSeekableRange(ranges([0, 5], [90, 150]))).toEqual({ start: 90, end: 150 })
  })

  it('rejects a zero-length or reversed range', () => {
    expect(lastSeekableRange(ranges([10, 10]))).toBeNull()
    expect(lastSeekableRange(ranges([10, 5]))).toBeNull()
  })

  it('rejects an infinite end', () => {
    expect(lastSeekableRange(ranges([0, Number.POSITIVE_INFINITY]))).toBeNull()
  })
})

describe('readTimebase', () => {
  it('reads a VOD from its duration', () => {
    expect(readTimebase({ duration: 600, seekable: ranges([0, 600]) })).toEqual({
      kind: 'vod',
      duration: 600,
    })
  })

  it('treats an infinite duration as live', () => {
    expect(
      readTimebase({ duration: Number.POSITIVE_INFINITY, seekable: ranges([120, 300]) }),
    ).toEqual({ kind: 'live', seekableStart: 120, seekableEnd: 300 })
  })

  it('treats an implausibly long duration as live', () => {
    const timebase = readTimebase({ duration: 9_000_000, seekable: ranges([100, 400]) })
    expect(timebase?.kind).toBe('live')
  })

  it('honours an explicit live hint over a finite duration', () => {
    const timebase = readTimebase({ duration: 300, seekable: ranges([10, 300]) }, true)
    expect(timebase).toEqual({ kind: 'live', seekableStart: 10, seekableEnd: 300 })
  })

  it('honours an explicit VOD hint over an infinite duration', () => {
    const timebase = readTimebase(
      { duration: Number.POSITIVE_INFINITY, seekable: ranges([0, 100]) },
      false,
    )
    // Duration is unusable, so it falls back to the seekable window.
    expect(timebase).toEqual({ kind: 'live', seekableStart: 0, seekableEnd: 100 })
  })

  it('returns null when nothing is known yet', () => {
    expect(readTimebase({ duration: Number.NaN, seekable: ranges() })).toBeNull()
  })

  it('falls back to the seekable window before duration arrives', () => {
    expect(readTimebase({ duration: 0, seekable: ranges([0, 12]) })).toEqual({
      kind: 'live',
      seekableStart: 0,
      seekableEnd: 12,
    })
  })
})

const vod: Timebase = { kind: 'vod', duration: 600 }
const live: Timebase = { kind: 'live', seekableStart: 100, seekableEnd: 400 }

describe('seek bounds', () => {
  it('bounds a VOD by 0 and duration', () => {
    expect(seekFloor(vod)).toBe(0)
    expect(seekCeiling(vod)).toBe(600)
    expect(windowSeconds(vod)).toBe(600)
  })

  it('bounds a live stream by its DVR window', () => {
    expect(seekFloor(live)).toBe(100)
    expect(seekCeiling(live)).toBe(400)
    expect(liveEdge(live)).toBe(400)
    expect(windowSeconds(live)).toBe(300)
  })

  it('clamps below the floor and reports the shortfall', () => {
    expect(clampSeek(40, live)).toEqual({ target: 100, clamped: true, shortfall: 60 })
  })

  it('clamps above the ceiling', () => {
    expect(clampSeek(700, vod)).toEqual({ target: 600, clamped: true, shortfall: 100 })
  })

  it('passes an in-range target through untouched', () => {
    expect(clampSeek(250, live)).toEqual({ target: 250, clamped: false, shortfall: 0 })
  })
})

describe('planRewind', () => {
  it('plans a rewind that fits', () => {
    expect(planRewind(390, 30, live)).toEqual({ target: 360, clamped: false, shortfall: 0 })
  })

  it('reports how much of a rewind the DVR window cannot cover', () => {
    // 60 s requested from 130 s, but only 30 s of window remain behind it.
    const plan = planRewind(130, 60, live)
    expect(plan.target).toBe(100)
    expect(plan.clamped).toBe(true)
    expect(plan.shortfall).toBeCloseTo(30, 6)
  })

  it('handles a forward move (negative rewind)', () => {
    expect(planRewind(200, -50, live)).toEqual({ target: 250, clamped: false, shortfall: 0 })
  })
})

describe('live edge helpers', () => {
  it('treats a playhead within tolerance as live', () => {
    expect(isNearLiveEdge(399, live)).toBe(true)
    expect(isNearLiveEdge(390, live)).toBe(false)
  })

  it('measures latency behind the edge', () => {
    expect(latencyBehindEdge(370, live)).toBe(30)
    expect(latencyBehindEdge(500, live)).toBe(0)
    expect(latencyBehindEdge(100, vod)).toBe(0)
  })

  it('accepts a seek that landed within a keyframe/audio-frame boundary', () => {
    expect(seekReached(120.02, 120)).toBe(true)
    expect(seekReached(120.1, 120)).toBe(true)
    expect(seekReached(120.4, 120)).toBe(false)
  })

  it('adapts live sync margin and catch-up floor to observed GOP segment durations up to 8 s', () => {
    expect(liveSyncMarginSeconds()).toBe(3)
    expect(liveSyncMarginSeconds({ localBuffer: true })).toBe(4.5)
    expect(liveSyncMarginSeconds({ localBuffer: true, segmentDuration: 2 })).toBe(3.5)
    expect(liveSyncMarginSeconds({ localBuffer: true, segmentDuration: 4 })).toBe(6.5)
    expect(liveSyncMarginSeconds({ localBuffer: true, segmentDuration: 6 })).toBe(9.5)
    expect(liveSyncMarginSeconds({ localBuffer: true, segmentDuration: 8 })).toBe(12.5)
    expect(liveSyncMarginSeconds({ localBuffer: true, segmentDuration: 12 })).toBe(13)
    expect(liveCatchupFloorSeconds()).toBe(1.5)
    expect(liveCatchupFloorSeconds({ localBuffer: true, segmentDuration: 2 })).toBe(1.5)
    expect(liveCatchupFloorSeconds({ localBuffer: true, segmentDuration: 4 })).toBe(2.5)
    expect(liveCatchupFloorSeconds({ localBuffer: true, segmentDuration: 6 })).toBe(3.5)
    expect(liveCatchupFloorSeconds({ localBuffer: true, segmentDuration: 8 })).toBe(4.5)
  })

  it('extrapolates liveSyncTarget across segment seal phase without crossing the starve floor', () => {
    const sealed = { kind: 'live', seekableStart: 100, seekableEnd: 400 } as const
    const opts = { bufferedEnd: 400, localBuffer: true, segmentDuration: 4, currentTime: 370 }
    // 3 s after the 4 s segment sealed: target advances by +3 s (393.5 -> 396.5), leaving 3.5 s headroom.
    expect(liveSyncTarget(sealed, { ...opts, sealElapsedSeconds: 3 })).toBe(396.5)
    // Even if upstream stalls for 12 s without sealing, target stops at bufferedEnd - floor (397.5).
    expect(liveSyncTarget(sealed, { ...opts, sealElapsedSeconds: 12 })).toBe(397.5)
  })

  it('keeps liveSyncTarget and isNearLiveEdge consistent across 4 s GOP sealing steps', () => {
    const sealed = { kind: 'live', seekableStart: 100, seekableEnd: 400 } as const
    const opts = { bufferedEnd: 400, localBuffer: true, segmentDuration: 4 }
    // Safe live target leaves 6.5 s of headroom so the next 4 s segment seals without stalling.
    expect(liveSyncTarget(sealed, { ...opts, currentTime: 380 })).toBe(393.5)
    expect(liveLagBehindTarget(393.5, sealed, opts)).toBe(0)
    expect(isNearLiveEdge(393.5, sealed, undefined, opts)).toBe(true)
    expect(isNearLiveEdge(391, sealed, undefined, opts)).toBe(false)
    // Even if hls.js reports an aggressive livePosition near the edge, safety margin still wins.
    expect(liveSyncTarget(sealed, { bufferedEnd: 400, livePosition: 399.8, currentTime: 397.5 })).toBe(397.5)
    // Explicit user seeks stop at the safe live target instead of draining into a stall.
    expect(clampLiveUserSeek(399.5, sealed, { ...opts, currentTime: 380 }))
      .toEqual({ target: 393.5, clamped: true, shortfall: 6 })
  })

  it('aligns liveTimelineEnd to the safe live target without shrinking behind currentTime or floor', () => {
    const sealed = { kind: 'live', seekableStart: 100, seekableEnd: 400 } as const
    const opts = { bufferedEnd: 400, localBuffer: true, segmentDuration: 4 }
    // Safe live target is 393.5: playhead at 393.5 maps to 100%, rewound playhead at 380 keeps 13.5 s whitespace.
    expect(liveTimelineEnd(sealed, 393.5, opts)).toBe(393.5)
    expect(liveTimelineEnd(sealed, 380, opts)).toBe(393.5)
    // Playhead slightly ahead of safe live target never shrinks the right edge backwards.
    expect(liveTimelineEnd(sealed, 396, opts)).toBe(396)
    // Freshly opened buffer with zero-width window still stays >= floor + 0.1.
    const fresh = { kind: 'live', seekableStart: 100, seekableEnd: 100 } as const
    expect(liveTimelineEnd(fresh, 100, { bufferedEnd: 100 })).toBeCloseTo(100.1, 6)
    // VOD ignores live target calculation and keeps duration.
    expect(liveTimelineEnd(vod, 100)).toBe(600)
  })

  it('applies 4 s enter / 1.5 s exit hysteresis in nextLiveLagIndicatorState and resets on scope change', () => {
    let state = { active: false, scopeKey: 's1' }
    state = nextLiveLagIndicatorState(state, 3.9, 's1')
    expect(state.active).toBe(false)
    state = nextLiveLagIndicatorState(state, 4.0, 's1')
    expect(state.active).toBe(true)
    // Stays latched above 1.5 s.
    state = nextLiveLagIndicatorState(state, 2.0, 's1')
    expect(state.active).toBe(true)
    // Clears at <= 1.5 s.
    state = nextLiveLagIndicatorState(state, 1.5, 's1')
    expect(state.active).toBe(false)
    // Re-latch and verify scopeKey change clears immediately even at 2.5 s.
    state = nextLiveLagIndicatorState(state, 5.0, 's1')
    expect(state.active).toBe(true)
    state = nextLiveLagIndicatorState(state, 2.5, 's2')
    expect(state).toEqual({ active: false, scopeKey: 's2' })
  })
})

describe('describeLevels', () => {
  it('puts 自动 first and sorts the rest highest quality first', () => {
    const options = describeLevels([
      { height: 480, width: 854, bitrate: 1_200_000 },
      { height: 1080, width: 1920, bitrate: 6_000_000 },
      { height: 720, width: 1280, bitrate: 3_000_000 },
    ])
    expect(options[0]).toEqual(AUTO_QUALITY)
    expect(options.map((option) => option.label)).toEqual(['自动', '1080p', '720p', '480p'])
    expect(options[1]?.level).toBe(1)
  })

  it('falls back to a name, then to bitrate', () => {
    const options = describeLevels([{ name: '原画' }, { bitrate: 800_000 }])
    expect(options.map((option) => option.label)).toEqual(['自动', '原画', '800 kbps'])
  })

  it('disambiguates two levels with the same height', () => {
    const options = describeLevels([
      { height: 720, width: 1280, bitrate: 3_000_000 },
      { height: 720, width: 1280, bitrate: 1_500_000 },
    ])
    expect(options[1]?.label).not.toBe(options[2]?.label)
    expect(options[1]?.label).toContain('720p')
  })

  it('labels an unknown level rather than dropping it', () => {
    const options = describeLevels([{}])
    expect(options[1]).toMatchObject({ level: 0, label: '未知' })
  })

  it('returns only 自动 for an empty level list', () => {
    expect(describeLevels([])).toEqual([AUTO_QUALITY])
  })
})

describe('activeQualityLabel', () => {
  const options = describeLevels([
    { height: 480, bitrate: 1_000_000 },
    { height: 1080, bitrate: 6_000_000 },
  ])

  it('names the pinned level', () => {
    expect(activeQualityLabel(options, 1, 1)).toBe('1080p')
  })

  it('shows what automatic selected', () => {
    expect(activeQualityLabel(options, -1, 0)).toBe('自动（480p）')
  })

  it('degrades gracefully when the level is unknown', () => {
    expect(activeQualityLabel(options, 9, 9)).toBe('未知')
    expect(activeQualityLabel(options, -1, 9)).toBe('自动')
  })
})

const FakeHls = {
  ErrorTypes: { NETWORK_ERROR: 'networkError', MEDIA_ERROR: 'mediaError', OTHER_ERROR: 'otherError' },
} as unknown as Parameters<typeof translateHlsError>[0]

describe('translateHlsError', () => {
  const translate = (data: Parameters<typeof translateHlsError>[1]): MediaError =>
    translateHlsError(FakeHls, data)

  it('explains an expired playback URL', () => {
    const error = translate({
      fatal: true,
      type: 'networkError',
      details: 'manifestLoadError',
      response: { code: 403 },
    })
    expect(error.message).toContain('403')
    expect(error.hint).toContain('可能已过期，请重新载入片源')
  })

  it('explains a missing playlist', () => {
    const error = translate({ fatal: true, type: 'networkError', details: 'manifestParsingError' })
    expect(error.message).toContain('播放列表')
    expect(error.hint).toContain('检查地址是否有效，然后重新载入片源')
  })

  it('reports other network errors with their detail', () => {
    const error = translate({ fatal: false, type: 'networkError', details: 'fragLoadTimeOut' })
    expect(error.message).toBe('直播连接失败')
    expect(error.detail?.details).toBe('fragLoadTimeOut')
    expect(error.fatal).toBe(false)
  })

  it.each(['bufferStalledError', 'bufferNudgeOnStall', 'bufferSeekOverHole'])('explains non-fatal %s as buffering stall instead of decode failure', details => {
    const error = translate({ fatal: false, type: 'mediaError', details })
    expect(error.fatal).toBe(false)
    expect(error.message).toBe('缓冲不足')
    expect(error.hint).toBe('正在等待新分片或重新取流')
    expect(error.detail?.details).toBe(details)
  })

  it.each(['bufferStalledError', 'bufferNudgeOnStall', 'bufferSeekOverHole'])('explains fatal %s as stalled playback interruption instead of decode failure', details => {
    const error = translate({ fatal: true, type: 'mediaError', details })
    expect(error.fatal).toBe(true)
    expect(error.message).toBe('缓冲停滞，播放中断')
    expect(error.hint).toBe('正在尝试恢复缓冲')
    expect(error.detail?.details).toBe(details)
  })

  it.each([
    ['bufferAddCodecError', false, undefined],
    ['bufferAppendError', true, '正在尝试恢复缓冲'],
    ['fragParsingError', true, '正在尝试恢复缓冲'],
    ['bufferIncompatibleCodecsError', true, '正在尝试恢复缓冲'],
  ] as const)('keeps real media decode errors (%s) as decode failures', (details, fatal, hint) => {
    const error = translate({ fatal, type: 'mediaError', details })
    expect(error.fatal).toBe(fatal)
    expect(error.message).toBe('视频解码失败')
    expect(error.hint).toBe(hint)
    expect(error.detail?.details).toBe(details)
  })

  it('falls through for unknown error types', () => {
    const error = translate({ fatal: true, type: 'otherError', details: 'keySystemNoKeys' })
    expect(error.message).toBe('播放器出错')
  })
})

describe('attachMedia HLS precedence', () => {
  /** Just enough hls.js for `attachMedia` to wire itself up. */
  function fakeModule(supported: boolean): { module: unknown; instances: number; configs: unknown[] } {
    const counter = { instances: 0 }
    const configs: unknown[] = []
    class FakeInstance {
      levels: unknown[] = []
      currentLevel = -1
      nextLevel = -1
      liveSyncPosition: number | null = null
      constructor(config?: unknown) {
        counter.instances += 1
        configs.push(config)
      }
      on(): void {}
      loadSource(): void {}
      attachMedia(): void {}
      destroy(): void {}
    }
    const Hls = Object.assign(FakeInstance, {
      isSupported: () => supported,
      Events: {
        MANIFEST_PARSED: 'manifestParsed',
        LEVEL_LOADED: 'levelLoaded',
        LEVEL_SWITCHED: 'levelSwitched',
        ERROR: 'error',
      },
      ErrorTypes: { NETWORK_ERROR: 'networkError', MEDIA_ERROR: 'mediaError' },
    })
    return { module: { default: Hls }, instances: counter.instances, configs }
  }

  /** A video element that claims native HLS, which is what Chromium actually reports. */
  function video(): HTMLVideoElement {
    const element = document.createElement('video')
    element.canPlayType = () => 'maybe'
    return element
  }

  const hlsDescriptor = (): MediaDescriptor => ({
    kind: 'hls',
    url: 'https://example.test/live.m3u8',
    input: 'https://example.test/live.m3u8',
    label: '解说',
    loop: false,
    viaProxy: false,
  })

  function playlistFixture(playlists: Record<string, string>) {
    const requests: Array<{ url: string; type: string; time: number }> = []
    class PlaylistLoader implements Loader<PlaylistLoaderContext> {
      context: PlaylistLoaderContext | null = null
      stats: LoaderStats = {
        aborted: false, loaded: 0, retry: 0, total: 0, chunkCount: 0, bwEstimate: 0,
        loading: { start: 0, first: 0, end: 0 }, parsing: { start: 0, end: 0 }, buffering: { start: 0, first: 0, end: 0 },
      }
      load(context: PlaylistLoaderContext, _config: LoaderConfiguration, callbacks: LoaderCallbacks<PlaylistLoaderContext>): void {
        this.context = context
        this.stats.loading.start = performance.now()
        // Browser transports resolve root-relative requests and return an absolute response URL.
        const url = new URL(context.url, document.baseURI).href
        requests.push({ url, type: context.type, time: this.stats.loading.start })
        queueMicrotask(() => {
          if (this.stats.aborted) return
          const data = playlists[url]
          if (!data) { callbacks.onError({ code: 404, text: 'fixture missing' }, context, null, this.stats); return }
          this.stats.loaded = this.stats.total = data.length
          this.stats.loading.first = this.stats.loading.end = performance.now()
          callbacks.onSuccess({ url, data, code: 200 }, this.stats, context, null)
        })
      }
      abort(): void { this.stats.aborted = true }
      destroy(): void { this.abort() }
    }
    return { loader: PlaylistLoader, requests }
  }

  const originalLoader = hlsLoader.load
  afterEach(() => {
    hlsLoader.load = originalLoader
    vi.unstubAllGlobals()
  })

  it('passes a config the real hls.js accepts', async () => {
    // The fake above accepts anything, so a config hls.js rejects on construction would
    // pass every other test here and only fail in the app. Feed the captured config to the
    // real constructor, whose validation runs before any media is attached.
    const fake = fakeModule(true)
    hlsLoader.load = () => Promise.resolve(fake.module as Awaited<ReturnType<typeof hlsLoader.load>>)
    await attachMedia(video(), { ...hlsDescriptor(), url: 'app://app/buffer/s/official/index.m3u8' })
    expect(fake.configs).toHaveLength(1)

    const { default: RealHls } = await import('hls.js')
    expect(() => new RealHls(fake.configs[0] as ConstructorParameters<typeof RealHls>[0]).destroy()).not.toThrow()
  })

  it('bounds MSE buffer durations and size tightly for 4K60 local streams and tightens dynamically on bitrate/quota pressure', async () => {
    const uhdLimits = computeHlsBufferLimits(true, { height: 2160, fps: 60 })
    const qhdLimits = computeHlsBufferLimits(true, { height: 1440, fps: 60 })
    const hdLimits = computeHlsBufferLimits(true, { height: 1080, fps: 60 })
    expect(uhdLimits.maxBufferSize).toBe(48_000_000)
    expect(uhdLimits.backBufferLength).toBe(12)
    expect(uhdLimits.maxBufferLength).toBe(12)
    expect(uhdLimits.maxMaxBufferLength).toBe(18)
    expect(uhdLimits.frontBufferFlushThreshold).toBe(24)
    expect(uhdLimits.backBufferLength).toBeLessThan(qhdLimits.backBufferLength)
    expect(qhdLimits.backBufferLength).toBeLessThan(hdLimits.backBufferLength)

    const handlers = new Map<string, (...args: any[]) => void>()
    const instances: Array<{ config: Record<string, any> }> = []
    class FakeHls {
      static isSupported = () => true
      static DefaultConfig = { loader: class {} }
      static Events = {
        MANIFEST_PARSED: 'manifestParsed', LEVEL_LOADED: 'levelLoaded', LEVEL_SWITCHED: 'levelSwitched',
        FRAG_LOADING: 'fragLoading', FRAG_LOADED: 'fragLoaded', FRAG_BUFFERED: 'fragBuffered',
        FRAG_CHANGED: 'fragChanged', LEVEL_SWITCHING: 'levelSwitching', ERROR: 'error',
      }
      static ErrorTypes = { NETWORK_ERROR: 'networkError', MEDIA_ERROR: 'mediaError' }
      levels: unknown[] = []
      currentLevel = -1
      nextLevel = -1
      liveSyncPosition: number | null = null
      constructor(public config: Record<string, any>) { instances.push(this) }
      on(event: string, handler: (...args: any[]) => void): void { handlers.set(event, handler) }
      loadSource(): void {}
      attachMedia(): void {}
      destroy(): void {}
    }
    hlsLoader.load = () => Promise.resolve({ default: FakeHls } as unknown as Awaited<ReturnType<typeof hlsLoader.load>>)

    const uhdElement = video()
    const uhdAttachment = await attachMedia(uhdElement, {
      ...hlsDescriptor(),
      url: 'app://app/buffer/s/official/index.m3u8',
      sourceQuality: '315',
      sourceQualities: [{ id: '315', label: '2160p60', height: 2160, fps: 60, adaptive: true }],
    })
    const uhdConfig = instances[0]!.config
    expect(uhdConfig).toMatchObject({
      backBufferLength: 12,
      maxBufferLength: 12,
      maxMaxBufferLength: 18,
      maxBufferSize: 48_000_000,
      frontBufferFlushThreshold: 24,
    })
    const { default: RealHls } = await import('hls.js')
    expect(() => new RealHls(uhdConfig).destroy()).not.toThrow()
    uhdAttachment.destroy()

    const dynamicElement = video()
    const dynamicAttachment = await attachMedia(dynamicElement, {
      ...hlsDescriptor(),
      url: 'app://app/buffer/s/official/index.m3u8',
    })
    const dynConfig = instances[1]!.config
    expect(dynConfig.backBufferLength).toBe(60)
    handlers.get('fragLoaded')?.('fragLoaded', {
      frag: { type: 'main', cc: 0, level: 0, sn: 1, start: 0, duration: 2 },
      payload: new ArrayBuffer(10 * 1024 * 1024),
    })
    expect(dynConfig.backBufferLength).toBeLessThanOrEqual(15)
    expect(dynConfig.maxBufferLength).toBeLessThanOrEqual(15)

    const backBeforeFull = dynConfig.backBufferLength
    handlers.get('error')?.('error', { fatal: false, type: 'mediaError', details: 'bufferFullError' })
    expect(dynConfig.backBufferLength).toBeLessThan(backBeforeFull)
    expect(dynConfig.backBufferLength).toBeGreaterThanOrEqual(6)
    dynamicAttachment.destroy()
  })

  it('aligns local buffer liveSyncDurationCount with YouTube 8 s startup buffer so initial lag stays within live tolerance', async () => {
    const fake = fakeModule(true)
    hlsLoader.load = () => Promise.resolve(fake.module as Awaited<ReturnType<typeof hlsLoader.load>>)
    await attachMedia(video(), { ...hlsDescriptor(), platform: 'youtube', url: 'app://app/buffer/s/official/index.m3u8' })
    const { default: RealHls } = await import('hls.js')
    const real = new RealHls(fake.configs[0] as ConstructorParameters<typeof RealHls>[0])
    try {
      for (const { segDur, targetDuration, edge } of [
        { segDur: 2, targetDuration: 2, edge: 8 },
        { segDur: 2.05, targetDuration: 3, edge: 10 },
        { segDur: 5, targetDuration: 5, edge: 10 },
        { segDur: 6, targetDuration: 6, edge: 24 },
      ]) {
        const details = {
          live: true, fragmentStart: 0, edge, targetduration: targetDuration,
          totalduration: edge, holdBack: 0, partHoldBack: 0, partTarget: 0, age: 0, drift: 1,
        }
        Object.defineProperty(real, 'latestLevelDetails', { configurable: true, get: () => details })
        const startPos = real.liveSyncPosition!
        const lag = liveLagBehindTarget(startPos, { kind: 'live', seekableStart: 0, seekableEnd: edge }, {
          bufferedEnd: edge, localBuffer: true, segmentDuration: segDur,
        })
        expect(lag, `segDur=${segDur} td=${targetDuration}`).toBeLessThan(1.5)
      }
    } finally {
      real.destroy()
    }
  })

  it.each(['vp09.00.51.08', 'av01.0.12M.08'])('accepts a local fMP4 playlist and %s through real hls.js with the app config', async codec => {
    const fake = fakeModule(true)
    hlsLoader.load = () => Promise.resolve(fake.module as Awaited<ReturnType<typeof hlsLoader.load>>)
    const base = 'app://app/buffer/session/official/capability/'
    await attachMedia(video(), { ...hlsDescriptor(), url: base + 'index.m3u8' })
    // Only the browser's codec support and playlist IO are faked. The installed
    // hls.js parses CODECS, EXT-X-MAP, segments and discontinuities itself.
    const supportedTypes: string[] = []
    vi.stubGlobal('MediaSource', { isTypeSupported: (type: string) => {
      supportedTypes.push(type)
      return type.includes(codec) || type.includes('mp4a.40.2')
    } })
    const playlists: Record<string, string> = {
      [base + 'master.m3u8']: [
        '#EXTM3U', `#EXT-X-STREAM-INF:BANDWIDTH=9000000,RESOLUTION=2560x1440,FRAME-RATE=60,CODECS="${codec},mp4a.40.2"`,
        'index.m3u8', '',
      ].join('\n'),
      [base + 'index.m3u8']: [
        '#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-TARGETDURATION:2', '#EXT-X-MEDIA-SEQUENCE:10',
        '#EXT-X-MAP:URI="init_0.mp4"', '#EXTINF:2.000,', 'segment_0_000000010.m4s',
        '#EXT-X-DISCONTINUITY', '#EXT-X-MAP:URI="init_1.mp4"', '#EXTINF:2.000,', 'segment_1_000000011.m4s', '',
      ].join('\n'),
    }
    const fixture = playlistFixture(playlists)
    const { default: RealHls } = await import('hls.js')
    const real = new RealHls({
      ...fake.configs[0] as ConstructorParameters<typeof RealHls>[0], loader: fixture.loader,
    })
    try {
      const details = await new Promise<import('hls.js').LevelDetails>((resolve, reject) => {
        // Loader exceptions are nonfatal in hls.js, but must fail this fixture
        // immediately instead of leaving LEVEL_LOADED pending until timeout.
        real.on(RealHls.Events.ERROR, (_event, data) => reject(new Error(data.details, { cause: data.error })))
        real.on(RealHls.Events.LEVEL_LOADED, (_event, data) => resolve(data.details))
        real.loadSource(base + 'master.m3u8')
      })
      expect(real.levels[0]).toMatchObject({ videoCodec: codec, audioCodec: 'mp4a.40.2', width: 2560, height: 1440 })
      expect(supportedTypes.some(type => type.includes(codec))).toBe(true)
      expect(details.live).toBe(true)
      expect(details.totalduration).toBe(4)
      expect(details.fragments.map(fragment => fragment.url)).toEqual([
        base + 'segment_0_000000010.m4s', base + 'segment_1_000000011.m4s',
      ])
      expect(details.fragments[0]?.initSegment?.url).toBe(base + 'init_0.mp4')
      expect(details.fragments[1]?.initSegment?.url).toBe(base + 'init_1.mp4')
      expect(details.fragments[1]?.cc).toBe((details.fragments[0]?.cc ?? 0) + 1)
      expect(fixture.requests.map(({ url, type }) => ({ url, type }))).toEqual([
        { url: base + 'master.m3u8', type: 'manifest' },
        { url: base + 'index.m3u8', type: 'level' },
      ])
    } finally { real.destroy() }
  })

  it.each(['app://app/buffer/session/official/', '/buffer/session/official/'])(
    'loads a direct local live playlist without postponing or duplicating its first refresh: %s', async base => {
      const fake = fakeModule(true)
      hlsLoader.load = () => Promise.resolve(fake.module as Awaited<ReturnType<typeof hlsLoader.load>>)
      const source = base + 'index.m3u8'
      await attachMedia(video(), { ...hlsDescriptor(), url: source })
      vi.stubGlobal('MediaSource', { isTypeSupported: () => true })
      const url = new URL(source, document.baseURI).href
      const fixture = playlistFixture({ [url]: [
        '#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-TARGETDURATION:2', '#EXT-X-MEDIA-SEQUENCE:10',
        '#EXT-X-MAP:URI="init_0.mp4"', '#EXTINF:2,', 'segment_0_000000010.m4s',
        '#EXTINF:2,', 'segment_0_000000011.m4s', '',
      ].join('\n') })
      const { default: RealHls } = await import('hls.js')
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] })
      const real = new RealHls({
        ...fake.configs[0] as ConstructorParameters<typeof RealHls>[0], loader: fixture.loader,
      })
      const errors: string[] = []
      let parsedAsMaster = false
      try {
        const details = await new Promise<import('hls.js').LevelDetails>((resolve, reject) => {
          real.on(RealHls.Events.ERROR, (_event, data) => {
            errors.push(data.details)
            reject(new Error(`${data.details} (${data.context?.url ?? data.url})`, { cause: data.error }))
          })
          real.on(RealHls.Events.MANIFEST_PARSED, () => { parsedAsMaster = real.levels[0]?.details === undefined })
          real.on(RealHls.Events.LEVEL_LOADED, (_event, data) => resolve(data.details))
          real.loadSource(source)
        })
        expect(parsedAsMaster).toBe(true)
        expect(details.live).toBe(true)
        expect(details.fragments).toHaveLength(2)
        expect(details.fragments[0]?.initSegment?.url).toBe(new URL('init_0.mp4', url).href)
        expect(fixture.requests).toEqual([
          { url, type: 'manifest', time: 0 },
          { url, type: 'level', time: 0 },
        ])
        await vi.advanceTimersByTimeAsync(1999)
        expect(fixture.requests).toHaveLength(2)
        await vi.advanceTimersByTimeAsync(1)
        expect(fixture.requests).toEqual([
          { url, type: 'manifest', time: 0 },
          { url, type: 'level', time: 0 },
          { url, type: 'level', time: 2000 },
        ])
        await vi.advanceTimersByTimeAsync(999)
        expect(fixture.requests).toHaveLength(3)
        await vi.advanceTimersByTimeAsync(1)
        expect(fixture.requests.at(-1)).toEqual({ url, type: 'level', time: 3000 })
        expect(fixture.requests).toHaveLength(4)
        expect(errors).toEqual([])
      } finally {
        real.destroy()
        vi.useRealTimers()
      }
    },
  )

  it('keeps a deliberate rewind and rate nudge through real hls.js live-sync controllers', async () => {
    const fake = fakeModule(true)
    hlsLoader.load = () => Promise.resolve(fake.module as Awaited<ReturnType<typeof hlsLoader.load>>)
    await attachMedia(video(), { ...hlsDescriptor(), url: 'app://app/buffer/s/official/index.m3u8' })
    const { default: RealHls } = await import('hls.js')
    const real = new RealHls(fake.configs[0] as ConstructorParameters<typeof RealHls>[0])
    // Exercise the installed hls.js controllers with the exact app constructor
    // config. A config-only assertion would miss a catch-up or rate reset path.
    const controllers = real as unknown as {
      streamController: {
        media: HTMLVideoElement | null
        _hasEnoughToStart: boolean
        synchronizeToLiveEdge(details: unknown): void
      }
      latencyController: { media: HTMLVideoElement | null; onTimeupdate(): void }
    }
    const element = video()
    Object.defineProperties(element, {
      duration: { configurable: true, value: Infinity },
      readyState: { configurable: true, value: 4 },
      buffered: { configurable: true, value: ranges([100, 300]) },
    })
    const details = {
      live: true, fragmentStart: 100, edge: 300, targetduration: 2,
      totalduration: 200, holdBack: 6, partHoldBack: 0, partTarget: 0,
      age: 0, drift: 1,
    }
    Object.defineProperty(real, 'latestLevelDetails', { configurable: true, get: () => details })
    controllers.streamController.media = element
    controllers.streamController._hasEnoughToStart = true
    controllers.latencyController.media = element
    try {
      // Sixty seconds behind the live edge remains inside retained media. Both
      // the normal speed and our bounded nudge must survive playlist updates.
      for (const rate of [1, 0.95, 1.05]) {
        element.currentTime = 240
        element.playbackRate = rate
        for (let update = 0; update < 3; update += 1) {
          controllers.streamController.synchronizeToLiveEdge(details)
          controllers.latencyController.onTimeupdate()
          expect(element.currentTime).toBe(240)
          expect(element.playbackRate).toBe(rate)
        }
      }
      expect(real.maxLatency).toBe(Infinity)
    } finally {
      controllers.streamController.media = null
      controllers.latencyController.media = null
      real.destroy()
    }
  })

  it('prefers hls.js even when the browser says it can play HLS natively', async () => {
    const fake = fakeModule(true)
    hlsLoader.load = () => Promise.resolve(fake.module as Awaited<ReturnType<typeof hlsLoader.load>>)

    const element = video()
    const attachment = await attachMedia(element, hlsDescriptor())

    // Chromium answers "maybe" and does play the playlist, so a capability probe would take
    // the native path on the primary target browser. That silently drops two shipped
    // features: the 画质 dropdown has no levels to list, and `backBufferLength` no longer
    // holds the 60 s of history that rewinding depends on.
    expect(attachment.mode).toBe('hlsjs')
    // Native attach would have pointed the element at the playlist itself; hls.js feeds it
    // through MSE instead, so a bare `src` here would mean both were attached at once.
    expect(element.getAttribute('src')).toBeNull()
  })

  it('falls back to native playback when hls.js cannot run', async () => {
    hlsLoader.load = () =>
      Promise.resolve(fakeModule(false).module as Awaited<ReturnType<typeof hlsLoader.load>>)

    const element = video()
    const errors: MediaError[] = []
    const attachment = await attachMedia(element, hlsDescriptor(), {
      onError: (error) => errors.push(error),
    })

    // iOS Safari: no MSE for hls.js to attach to, and the platform player is the only way to
    // play the stream at all. It must actually be handed the URL, and it must not report an
    // error — a working fallback that still says "不支持" reads as a broken source.
    expect(attachment.mode).toBe('native')
    expect(element.src).toContain('live.m3u8')
    expect(errors).toEqual([])
  })

  it('reports a fatal error when neither hls.js nor the browser can play HLS', async () => {
    hlsLoader.load = () =>
      Promise.resolve(fakeModule(false).module as Awaited<ReturnType<typeof hlsLoader.load>>)

    const element = document.createElement('video')
    element.canPlayType = () => ''
    const errors: MediaError[] = []
    await attachMedia(element, hlsDescriptor(), { onError: (error) => errors.push(error) })

    expect(errors).toHaveLength(1)
    expect(errors[0]?.fatal).toBe(true)
    expect(errors[0]?.message).toContain('不支持')
  })

  it('reports observed segment duration from LEVEL_LOADED playlists', async () => {
    const handlers = new Map<string, (...args: unknown[]) => void>()
    class EventHls {
      levels: unknown[] = []
      currentLevel = -1
      nextLevel = -1
      liveSyncPosition: number | null = null
      on(event: string, listener: (...args: unknown[]) => void): void { handlers.set(event, listener) }
      loadSource(): void {}
      attachMedia(): void {}
      destroy(): void {}
    }
    const Hls = Object.assign(EventHls, {
      isSupported: () => true,
      Events: {
        MANIFEST_PARSED: 'manifestParsed',
        LEVEL_LOADED: 'levelLoaded',
        FRAG_CHANGED: 'fragChanged',
        LEVEL_SWITCHING: 'levelSwitching',
        FRAG_LOADING: 'fragLoading',
        FRAG_LOADED: 'fragLoaded',
        FRAG_BUFFERED: 'fragBuffered',
        LEVEL_SWITCHED: 'levelSwitched',
        ERROR: 'error',
      },
      ErrorTypes: { NETWORK_ERROR: 'networkError', MEDIA_ERROR: 'mediaError' },
    })
    hlsLoader.load = () => Promise.resolve({ default: Hls } as unknown as Awaited<ReturnType<typeof hlsLoader.load>>)
    const seen: Array<[number | null, number | null, number | null | undefined]> = []
    await attachMedia(video(), hlsDescriptor(), {
      onPlaylist: (start, end, segmentDuration) => seen.push([start, end, segmentDuration]),
    })
    handlers.get('levelLoaded')?.('levelLoaded', {
      details: {
        live: true,
        targetduration: 4,
        fragments: [
          { start: 0, duration: 2 },
          { start: 2, duration: 4 },
          { start: 6, duration: 4 },
        ],
      },
    })
    expect(seen).toEqual([[0, 10, 4]])
  })

  it('clears fatal error via onRecovered when playback resumes after the 6s recovery timeout expires', async () => {
    vi.useFakeTimers()
    try {
      const handlers = new Map<string, (...args: unknown[]) => void>()
      class RecoveryHls {
        levels: unknown[] = []
        currentLevel = -1
        nextLevel = -1
        liveSyncPosition: number | null = null
        startLoad = vi.fn()
        recoverMediaError = vi.fn()
        on(event: string, listener: (...args: unknown[]) => void): void { handlers.set(event, listener) }
        loadSource(): void {}
        attachMedia(): void {}
        destroy(): void {}
      }
      const Hls = Object.assign(RecoveryHls, {
        isSupported: () => true,
        Events: {
          MANIFEST_PARSED: 'manifestParsed',
          LEVEL_LOADED: 'levelLoaded',
          FRAG_CHANGED: 'fragChanged',
          LEVEL_SWITCHING: 'levelSwitching',
          FRAG_LOADING: 'fragLoading',
          FRAG_LOADED: 'fragLoaded',
          FRAG_BUFFERED: 'fragBuffered',
          LEVEL_SWITCHED: 'levelSwitched',
          ERROR: 'error',
        },
        ErrorTypes: { NETWORK_ERROR: 'networkError', MEDIA_ERROR: 'mediaError' },
      })
      hlsLoader.load = () => Promise.resolve({ default: Hls } as unknown as Awaited<ReturnType<typeof hlsLoader.load>>)
      const element = video()
      Object.defineProperty(element, 'readyState', { configurable: true, value: 4 })
      const errors: MediaError[] = []
      const recovered = vi.fn()
      const attachment = await attachMedia(element, hlsDescriptor(), {
        onError: error => errors.push(error),
        onRecovered: recovered,
      })
      handlers.get('error')?.('error', { fatal: true, type: 'networkError', details: 'fragLoadError' })
      expect(errors).toHaveLength(1)
      expect(errors[0]?.recovering).toBe(true)

      // After 6s the recovery timer marks recovering=false so callers can escalate if needed.
      await vi.advanceTimersByTimeAsync(6_000)
      expect(errors).toHaveLength(2)
      expect(errors[1]?.recovering).toBe(false)
      expect(recovered).not.toHaveBeenCalled()

      // If the still-attached HLS stream later resumes playback (e.g. during revival cooldown),
      // `playing` must still fire `onRecovered` instead of leaving the source stuck in error.
      element.dispatchEvent(new Event('playing'))
      expect(recovered).toHaveBeenCalledTimes(1)
      attachment.destroy()
    } finally {
      vi.useRealTimers()
    }
  })

  it('tries native playback when the hls.js chunk fails to load', async () => {
    hlsLoader.load = () => Promise.reject(new Error('chunk load failed'))

    const element = video()
    const errors: MediaError[] = []
    const attachment = await attachMedia(element, hlsDescriptor(), {
      onError: (error) => errors.push(error),
    })

    // A failed chunk is a broken deploy or a dropped connection, not an unsupported browser,
    // so it must not be the end of the attempt while a working player is still available.
    expect(attachment.mode).toBe('native')
    expect(element.src).toContain('live.m3u8')
    expect(errors).toEqual([])
  })

  it('R3-High #4: marks HLS audio inactive on muxed->video-only BUFFER_CODECS (despite stale tracks) and external audio-track removal (despite decoded bytes)', async () => {
    const handlers = new Map<string, (...args: unknown[]) => void>()
    let activeHls: AudioStateHls | null = null
    class AudioStateHls {
      levels: unknown[] = []
      currentLevel = -1
      nextLevel = -1
      liveSyncPosition: number | null = null
      audioTracks: Array<{ id: number; name?: string; url?: string }> = []
      audioTrack = -1
      recoverMediaError = vi.fn()
      constructor() { activeHls = this }
      on(event: string, listener: (...args: unknown[]) => void): void { handlers.set(event, listener) }
      loadSource(): void {}
      attachMedia(): void {}
      destroy(): void {}
    }
    const Hls = Object.assign(AudioStateHls, {
      isSupported: () => true,
      Events: {
        MANIFEST_PARSED: 'manifestParsed',
        BUFFER_RESET: 'bufferReset',
        BUFFER_CREATED: 'bufferCreated',
        BUFFER_CODECS: 'bufferCodecs',
        AUDIO_TRACKS_UPDATED: 'audioTracksUpdated',
        AUDIO_TRACK_SWITCHING: 'audioTrackSwitching',
        AUDIO_TRACK_SWITCHED: 'audioTrackSwitched',
        LEVEL_LOADED: 'levelLoaded',
        FRAG_CHANGED: 'fragChanged',
        LEVEL_SWITCHING: 'levelSwitching',
        FRAG_LOADING: 'fragLoading',
        FRAG_LOADED: 'fragLoaded',
        FRAG_BUFFERED: 'fragBuffered',
        LEVEL_SWITCHED: 'levelSwitched',
        ERROR: 'error',
      },
      ErrorTypes: { NETWORK_ERROR: 'networkError', MEDIA_ERROR: 'mediaError' },
    })
    hlsLoader.load = () => Promise.resolve({ default: Hls } as unknown as Awaited<ReturnType<typeof hlsLoader.load>>)

    const engine = new MediaEngine()
    try {
      const video = engine.element('commentary')
      Object.defineProperty(video, 'readyState', { configurable: true, value: 4 })
      Object.defineProperty(video, 'webkitAudioDecodedByteCount', { configurable: true, value: 4096 })
      await engine.load('commentary', hlsDescriptor())
      // Mark ready via playing event.
      video.dispatchEvent(new Event('playing'))

      // Case 1: Muxed stream -> video-only init segment while `data.tracks` retains old audiovideo buffer + decoded bytes stay > 0.
      handlers.get('bufferCreated')?.('bufferCreated', { tracks: { audiovideo: {} } })
      handlers.get('bufferCodecs')?.('bufferCodecs', { audiovideo: {}, tracks: { audiovideo: {} } })
      expect(engine.hasActiveAudioTrack('commentary')).toBe(true)

      handlers.get('bufferCodecs')?.('bufferCodecs', { video: {}, tracks: { video: {}, audiovideo: {} } })
      expect(engine.hasActiveAudioTrack('commentary')).toBe(false)

      // R4-High #3 + R5-High #2: Even when main track PREVIOUSLY had muxed audio (`mainStreamHasAudio = true`),
      // switching to external track and then back to main track (`url: ''`) MUST immediately invalidate prior
      // main-stream audio evidence on SWITCHING/SWITCHED BEFORE any new video-only BUFFER_CODECS arrives!
      handlers.get('bufferCodecs')?.('bufferCodecs', { audiovideo: {}, tracks: { audiovideo: {} } })
      activeHls!.audioTracks = [{ id: 0, name: 'ext', url: 'https://example.com/audio.m3u8' }, { id: 1, name: 'main', url: '' }]
      activeHls!.audioTrack = 0
      handlers.get('audioTracksUpdated')?.('audioTracksUpdated', { audioTracks: activeHls!.audioTracks })
      handlers.get('bufferCodecs')?.('bufferCodecs', { audio: {}, tracks: { video: {}, audio: {} } })
      expect(engine.hasActiveAudioTrack('commentary')).toBe(true)

      activeHls!.audioTrack = 1
      handlers.get('audioTrackSwitching')?.('audioTrackSwitching', { id: 1, url: '' })
      expect(engine.hasActiveAudioTrack('commentary')).toBe(false)
      handlers.get('audioTrackSwitched')?.('audioTrackSwitched', { id: 1, url: '' })
      expect(engine.hasActiveAudioTrack('commentary')).toBe(false)
      handlers.get('bufferCodecs')?.('bufferCodecs', { video: {}, tracks: { video: {}, audio: {} } })
      expect(engine.hasActiveAudioTrack('commentary')).toBe(false)

      // Switching back to external track 0 requires fresh audio codec confirmation (invalidated on switch).
      activeHls!.audioTrack = 0
      handlers.get('audioTrackSwitched')?.('audioTrackSwitched', { id: 0, url: 'https://example.com/audio.m3u8' })
      expect(engine.hasActiveAudioTrack('commentary')).toBe(false)
      handlers.get('bufferCodecs')?.('bufferCodecs', { audio: {}, tracks: { video: {}, audio: {} } })
      expect(engine.hasActiveAudioTrack('commentary')).toBe(true)

      // Deselecting all tracks (`audioTrack = -1`) and then re-selecting main track (`url: ''`)
      // MUST NOT borrow prior mainStreamHasAudio=true before a new muxed init segment arrives!
      handlers.get('bufferCodecs')?.('bufferCodecs', { audiovideo: {}, tracks: { audiovideo: {} } })
      expect(engine.hasActiveAudioTrack('commentary')).toBe(true)
      activeHls!.audioTrack = -1
      handlers.get('audioTracksUpdated')?.('audioTracksUpdated', { audioTracks: activeHls!.audioTracks })
      expect(engine.hasActiveAudioTrack('commentary')).toBe(false)
      activeHls!.audioTrack = 1
      handlers.get('audioTrackSwitched')?.('audioTrackSwitched', { id: 1, url: '' })
      expect(engine.hasActiveAudioTrack('commentary')).toBe(false)
      handlers.get('bufferCodecs')?.('bufferCodecs', { audiovideo: {}, tracks: { audiovideo: {} } })
      expect(engine.hasActiveAudioTrack('commentary')).toBe(true)

      // External audio tracks disappear while stale `audio` buffer & decoded bytes remain.
      activeHls!.audioTracks = []
      activeHls!.audioTrack = -1
      handlers.get('audioTracksUpdated')?.('audioTracksUpdated', { audioTracks: [] })
      expect(engine.hasActiveAudioTrack('commentary')).toBe(false)

      // Startup sequence in real hls.js: AUDIO_TRACKS_UPDATED with audioTrack = -1 -> fresh muxed BUFFER_CODECS
      // -> immediate AUDIO_TRACK_SWITCHING to main track (`url: ''`) MUST preserve the fresh main audio confirmation!
      activeHls!.audioTracks = [{ id: 0, name: 'main', url: '' }]
      activeHls!.audioTrack = -1
      handlers.get('audioTracksUpdated')?.('audioTracksUpdated', { audioTracks: activeHls!.audioTracks })
      expect(engine.hasActiveAudioTrack('commentary')).toBe(false)
      handlers.get('bufferCodecs')?.('bufferCodecs', { audiovideo: {}, tracks: { audiovideo: {} } })
      activeHls!.audioTrack = 0
      handlers.get('audioTrackSwitching')?.('audioTrackSwitching', { id: 0, url: '' })
      expect(engine.hasActiveAudioTrack('commentary')).toBe(true)

      // BUFFER_RESET / fatal MEDIA_ERROR (recoverMediaError) MUST invalidate stale audio confirmation AND stale
      // `firstFrame`, re-arming `watchFirstFrame` so audio-only black-screen recovery stays `firstFrame: false`
      // until a fresh decoded frame arrives.
      Object.defineProperty(video, 'videoWidth', { configurable: true, value: 1280 })
      video.dispatchEvent(new Event('loadeddata'))
      expect(engine.getState().commentary.firstFrame).toBe(true)

      handlers.get('error')?.('error', { fatal: true, type: 'mediaError', details: 'bufferAppendError' })
      expect(engine.getState().commentary.firstFrame).toBe(false)
      expect(engine.hasActiveAudioTrack('commentary')).toBe(false)
      // `canplay` without a new decoded frame clears the error to `ready`, while keeping `firstFrame: false` and audio `false`.
      video.dispatchEvent(new Event('canplay'))
      expect(engine.getState().commentary.status).toBe('ready')
      expect(engine.getState().commentary.firstFrame).toBe(false)
      expect(engine.hasActiveAudioTrack('commentary')).toBe(false)
      // Fresh `BUFFER_CODECS` + decoded frame restores both.
      handlers.get('bufferCodecs')?.('bufferCodecs', { audiovideo: {}, tracks: { audiovideo: {} } })
      video.dispatchEvent(new Event('loadeddata'))
      expect(engine.getState().commentary.firstFrame).toBe(true)
      expect(engine.hasActiveAudioTrack('commentary')).toBe(true)
    } finally {
      engine.dispose()
    }
  })
})
