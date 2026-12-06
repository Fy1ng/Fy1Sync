import { describe, expect, it, vi } from 'vitest'
import { attachMedia, hlsLoader } from './hlsController'
import {
  liveCatchupFloorSeconds,
  liveSyncMarginSeconds,
  liveSyncTarget,
} from './timebase'
import type { MediaDescriptor } from '../core/types'

function createFakeHlsClass() {
  const created: Array<{
    config: Record<string, unknown>
    handlers: Map<string, Array<(event: string, data: Record<string, unknown>) => void>>
    emit: (event: string, data: Record<string, unknown>) => void
    loadSource: ReturnType<typeof vi.fn>
    attachMedia: ReturnType<typeof vi.fn>
    stopLoad: ReturnType<typeof vi.fn>
    startLoad: ReturnType<typeof vi.fn>
    destroy: ReturnType<typeof vi.fn>
  }> = []

  const Events = {
    MANIFEST_PARSED: 'hlsManifestParsed',
    LEVEL_LOADED: 'hlsLevelLoaded',
    FRAG_CHANGED: 'hlsFragChanged',
    FRAG_LOADING: 'hlsFragLoading',
    FRAG_LOADED: 'hlsFragLoaded',
    FRAG_BUFFERED: 'hlsFragBuffered',
    LEVEL_SWITCHING: 'hlsLevelSwitching',
    LEVEL_SWITCHED: 'hlsLevelSwitched',
    ERROR: 'hlsError',
    BUFFER_RESET: 'hlsBufferReset',
    BUFFER_CREATED: 'hlsBufferCreated',
    BUFFER_CODECS: 'hlsBufferCodecs',
    AUDIO_TRACKS_UPDATED: 'hlsAudioTracksUpdated',
    AUDIO_TRACK_SWITCHING: 'hlsAudioTrackSwitching',
    AUDIO_TRACK_SWITCHED: 'hlsAudioTrackSwitched',
  }

  class FakeHls {
    static Events = Events
    static ErrorTypes = { NETWORK_ERROR: 'networkError', MEDIA_ERROR: 'mediaError' }
    static DefaultConfig = { loader: class { load() {} destroy() {} abort() {} }, pLoader: undefined }
    static isSupported = () => true

    config: Record<string, unknown>
    levels = []
    autoLevelEnabled = true
    liveSyncPosition: number | null = 8.4
    private handlers = new Map<string, Array<(event: string, data: Record<string, unknown>) => void>>()
    loadSource = vi.fn()
    attachMedia = vi.fn()
    stopLoad = vi.fn()
    startLoad = vi.fn()
    destroy = vi.fn()

    constructor(config: Record<string, unknown>) {
      this.config = { ...config }
      created.push({
        config: this.config,
        handlers: this.handlers,
        emit: (event, data) => {
          for (const fn of this.handlers.get(event) ?? []) fn(event, data)
        },
        loadSource: this.loadSource,
        attachMedia: this.attachMedia,
        stopLoad: this.stopLoad,
        startLoad: this.startLoad,
        destroy: this.destroy,
      })
    }

    on(event: string, fn: (event: string, data: Record<string, unknown>) => void) {
      const list = this.handlers.get(event) ?? []
      list.push(fn)
      this.handlers.set(event, list)
    }
  }

  return { FakeHls, created, Events }
}

function makeFakeVideo(init: { currentTime?: number; paused?: boolean; readyState?: number } = {}): HTMLVideoElement {
  const listeners = new Map<string, Set<() => void>>()
  let paused = init.paused ?? false
  const video = {
    loop: false,
    currentTime: init.currentTime ?? 0,
    get paused() { return paused },
    seeking: false,
    ended: false,
    readyState: init.readyState ?? 4,
    HAVE_FUTURE_DATA: 3,
    HAVE_ENOUGH_DATA: 4,
    videoHeight: 2160,
    error: null,
    pause: vi.fn(() => { paused = true }),
    play: vi.fn(async () => { paused = false }),
    canPlayType: () => '',
    addEventListener: (ev: string, fn: () => void) => {
      const s = listeners.get(ev) ?? new Set()
      s.add(fn)
      listeners.set(ev, s)
    },
    removeEventListener: (ev: string, fn: () => void) => {
      listeners.get(ev)?.delete(fn)
    },
  }
  return video as unknown as HTMLVideoElement
}

describe('LL-HLS timebase margins and hlsController integration', () => {
  it('computes 1.5–2.0s LL-HLS safety margin from partTargetSeconds while keeping legacy whole-segment margins untouched', () => {
    expect(liveSyncMarginSeconds({ localBuffer: true, segmentDuration: 4, partTargetSeconds: 0.5 })).toBe(1.75)
    expect(liveSyncMarginSeconds({ localBuffer: true, segmentDuration: 4, partTargetSeconds: 0.52 })).toBe(1.81)
    expect(liveCatchupFloorSeconds({ localBuffer: true, segmentDuration: 4, partTargetSeconds: 0.5 })).toBe(1.0)
    // Legacy without partTargetSeconds preserves 4s * 1.5 + 0.5 = 6.5s
    expect(liveSyncMarginSeconds({ localBuffer: true, segmentDuration: 4 })).toBe(6.5)

    // LL-HLS disables whole-segment seal-phase extrapolation
    const tb = { kind: 'live' as const, seekableStart: 0, seekableEnd: 40 }
    const noExtrap = liveSyncTarget(tb, {
      localBuffer: true,
      bufferedEnd: 40,
      segmentDuration: 4,
      partTargetSeconds: 0.5,
      sealElapsedSeconds: 3.0,
    })
    expect(noExtrap).toBeCloseTo(38.25, 2)
  })

  it('omits paired liveSyncDurationCount/liveMaxLatencyDurationCount in LL-HLS mode, fixes part bitrate estimation, updates open anchor duration, and pauses on rewind window expiry', async () => {
    const { FakeHls, created, Events } = createFakeHlsClass()
    const loadSpy = vi.spyOn(hlsLoader, 'load').mockResolvedValue({ default: FakeHls } as never)
    try {
      const video = makeFakeVideo({ currentTime: 10, paused: false, readyState: 2 })
      const descriptor: MediaDescriptor = {
        kind: 'hls',
        url: 'app://app/buffer/sess-1/official/gen-1/index.m3u8',
        input: 'https://live.example.com/room',
        label: 'LL Test',
        loop: false,
        viaProxy: false,
        lowLatency: true,
        sourceQualities: [{ id: '4k', label: '4K', height: 2160, fps: 60 }],
        sourceQuality: '4k',
      }
      const playlistEvents: Array<{ start: number | null; end: number | null; seg: number | null; part: number | null }> = []
      const playingFragments: Array<{ sn: number; duration: number }> = []
      const rewindExpired = vi.fn()

      const attachment = await attachMedia(video, descriptor, {
        onPlaylist: (start, end, seg, part) => {
          playlistEvents.push({ start, end, seg: seg ?? null, part: part ?? null })
        },
        onPlayingFragment: frag => { playingFragments.push({ sn: frag.sn, duration: frag.duration }) },
        onRewindWindowExpired: rewindExpired,
      })

      expect(created).toHaveLength(1)
      const hls = created[0]!
      // Critical hls.js 1.6.16 config invariant: lowLatencyMode=true, maxLiveSyncPlaybackRate=1,
      // and BOTH liveSyncDurationCount & liveMaxLatencyDurationCount omitted so PART-HOLD-BACK wins.
      expect(hls.config.lowLatencyMode).toBe(true)
      expect(hls.config.maxLiveSyncPlaybackRate).toBe(1)
      expect(hls.config.liveSyncDurationCount).toBeUndefined()
      expect(hls.config.liveMaxLatencyDurationCount).toBeUndefined()

      // Enter open segment SN=2 when only part 0 (0.5s) was present
      hls.emit(Events.FRAG_CHANGED, { frag: { sn: 2, start: 4, duration: 0.5, cc: 0 } })
      expect(playingFragments.at(-1)).toEqual({ sn: 2, duration: 0.5 })

      // Subsequent parts arrive in LEVEL_LOADED with real hls.js Part.fragment field ->
      // playingFragment duration extends to 2.0s so castAnchor stays valid!
      hls.emit(Events.LEVEL_LOADED, {
        details: {
          live: true,
          edge: 6.0,
          targetduration: 4,
          partTarget: 0.5,
          fragments: [{ sn: 1, cc: 0, start: 0, duration: 4 }],
          partList: [
            { duration: 0.5, fragment: { sn: 2, cc: 0, start: 4, duration: 0.5 } },
            { duration: 0.5, fragment: { sn: 2, cc: 0, start: 4, duration: 0.5 } },
            { duration: 0.5, fragment: { sn: 2, cc: 0, start: 4, duration: 0.5 } },
            { duration: 0.5, fragment: { sn: 2, cc: 0, start: 4, duration: 0.5 } },
          ],
        },
      })
      expect(playingFragments.at(-1)).toEqual({ sn: 2, duration: 2.0 })
      expect(playlistEvents.at(-1)).toEqual({ start: 0, end: 6.0, seg: 4, part: 0.5 })

      // FRAG_LOADED with 0.5s part carrying 5 MB (= 80 Mbps!) must use part.duration (0.5s), not frag.duration (4s)
      const backBefore = hls.config.backBufferLength as number
      hls.emit(Events.FRAG_LOADED, {
        frag: { type: 'main', cc: 0, sn: 2, level: 0, start: 4, duration: 4 },
        part: { duration: 0.5 },
        payload: new Uint8Array(5 * 1024 * 1024),
      })
      expect(hls.config.backBufferLength as number).toBeLessThanOrEqual(backBefore)

      // Deliberately rewound playhead (ct=10) slides off sliding window start (first.start=15) while readyState<4:
      // must pause cleanly, stopLoad, and notify instead of letting hls.js snap currentTime to live edge!
      hls.emit(Events.LEVEL_LOADED, {
        details: {
          live: true,
          edge: 195,
          targetduration: 4,
          partTarget: 0.5,
          fragments: [{ sn: 4, cc: 0, start: 15, duration: 4 }],
          partList: [],
        },
      })
      expect(video.pause).toHaveBeenCalledTimes(1)
      expect(hls.stopLoad).toHaveBeenCalledTimes(1)
      expect(rewindExpired).toHaveBeenCalledWith({ currentTime: 10, windowStart: 15 })

      // Explicit catch-up resumes loading cleanly
      attachment.resumeLoad?.(194)
      expect(hls.startLoad).toHaveBeenCalledWith(-1)

      attachment.destroy()
    } finally {
      loadSpy.mockRestore()
    }
  })

  it('intercepts real hls.js StreamController.synchronizeToLiveEdge before paused expired playhead can snap to live', async () => {
    const HlsModule = await import('hls.js')
    const RealHls = HlsModule.default
    let capturedHls: InstanceType<typeof RealHls> | null = null
    class TrackedHls extends RealHls {
      constructor(config?: Record<string, unknown>) {
        super(config)
        capturedHls = this
      }
      override loadSource(): void {}
      override attachMedia(): void {}
    }
    vi.spyOn(TrackedHls, 'isSupported').mockReturnValue(true)
    const loadSpy = vi.spyOn(hlsLoader, 'load').mockResolvedValue({ default: TrackedHls } as never)
    try {
      const video = makeFakeVideo({ currentTime: 10, paused: true, readyState: 2 })
      Object.defineProperty(video, 'duration', { value: 300, configurable: true })
      const rewindExpired = vi.fn()
      const recovered = vi.fn()
      const descriptor: MediaDescriptor = {
        kind: 'hls',
        url: 'app://app/buffer/sess-1/official/gen-1/index.m3u8',
        input: 'https://live.example.com/room',
        label: 'Real Hls Guard',
        loop: false,
        viaProxy: false,
        lowLatency: true,
      }
      const attachment = await attachMedia(video, descriptor, {
        onRewindWindowExpired: rewindExpired,
        onRecovered: recovered,
      })
      expect(capturedHls).not.toBeNull()
      const sc = (capturedHls as unknown as {
        streamController: {
          media: HTMLVideoElement
          getLoadPosition: () => number
          synchronizeToLiveEdge: (details: unknown) => void
        }
      }).streamController
      sc.media = video
      vi.spyOn(capturedHls!, 'liveSyncPosition', 'get').mockReturnValue(198.5)
      const stopSpy = vi.spyOn(capturedHls!, 'stopLoad')
      const startSpy = vi.spyOn(capturedHls!, 'startLoad').mockImplementation(() => {})

      // Simulate hls.js internal synchronizeToLiveEdge firing when sliding window moves to [20, 200]
      // while video is paused at currentTime=10 with readyState=2 (< 4).
      sc.synchronizeToLiveEdge({
        live: true,
        fragmentStart: 20,
        edge: 200,
        targetduration: 4,
        fragments: [{ sn: 5, cc: 0, start: 20, duration: 4 }],
      })

      // Playhead MUST remain at 10 (NOT jumped to 198.5), loading must be halted, and notice must fire!
      expect(video.currentTime).toBe(10)
      expect(stopSpy).toHaveBeenCalledTimes(1)
      expect(rewindExpired).toHaveBeenCalledTimes(1)
      expect(rewindExpired).toHaveBeenCalledWith({ currentTime: 10, windowStart: 20 })

      // Explicit catch-up resumes loading and emits onRecovered
      attachment.resumeLoad?.(199)
      expect(startSpy).toHaveBeenCalledWith(-1)
      expect(recovered).toHaveBeenCalledTimes(1)

      attachment.destroy()
    } finally {
      loadSpy.mockRestore()
    }
  })
})
