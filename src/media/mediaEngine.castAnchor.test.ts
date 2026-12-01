import { describe, expect, it, vi, afterEach } from 'vitest'
import { hlsLoader } from './hlsController'
import { MediaEngine, parseLocalBufferGeneration } from './mediaEngine'

describe('MediaEngine cast anchor sampling', () => {
  const originalLoad = hlsLoader.load
  afterEach(() => {
    hlsLoader.load = originalLoad
  })

  it('parses local buffer generation from app:// and relative buffer URLs only', () => {
    expect(parseLocalBufferGeneration('app://app/buffer/sess-1/official/gen_abc-123/index.m3u8')).toBe('gen_abc-123')
    expect(parseLocalBufferGeneration('/buffer/sess-1/commentary/gen_xyz/index.m3u8')).toBe('gen_xyz')
    expect(parseLocalBufferGeneration('https://example.com/live.m3u8')).toBeNull()
    expect(parseLocalBufferGeneration('app://app/test-sources/official.mp4')).toBeNull()
  })

  it('samples synchronized fragment anchors only when both roles are steady at 1.0x and not seeking', async () => {
    type Listener = (event: string, data: unknown) => void
    const instances: Array<{ listeners: Map<string, Listener[]>; emit: (event: string, data: unknown) => void }> = []

    class FakeHls {
      static isSupported = () => true
      static DefaultConfig = { loader: class {} }
      static Events = {
        MANIFEST_PARSED: 'hlsManifestParsed',
        LEVEL_LOADED: 'hlsLevelLoaded',
        FRAG_CHANGED: 'hlsFragChanged',
        LEVEL_SWITCHING: 'hlsLevelSwitching',
        FRAG_LOADING: 'hlsFragLoading',
        FRAG_LOADED: 'hlsFragLoaded',
        FRAG_BUFFERED: 'hlsFragBuffered',
        LEVEL_SWITCHED: 'hlsLevelSwitched',
        ERROR: 'hlsError',
      }
      static ErrorTypes = { NETWORK_ERROR: 'networkError', MEDIA_ERROR: 'mediaError' }
      levels = []
      autoLevelEnabled = true
      liveSyncPosition = null
      currentLevel = -1
      nextLevel = -1
      listeners = new Map<string, Listener[]>()
      constructor() {
        instances.push({
          listeners: this.listeners,
          emit: (event, data) => {
            for (const fn of this.listeners.get(event) ?? []) fn(event, data)
          },
        })
      }
      on(event: string, fn: Listener) {
        const list = this.listeners.get(event) ?? []
        list.push(fn)
        this.listeners.set(event, list)
      }
      loadSource() {}
      attachMedia() {}
      destroy() {}
    }

    hlsLoader.load = vi.fn(async () => ({ default: FakeHls }) as unknown as Awaited<ReturnType<typeof originalLoad>>)

    const engine = new MediaEngine()
    try {
      await engine.load('official', {
        input: 'official-test',
        url: 'app://app/buffer/sess1/official/gen-off/index.m3u8',
        kind: 'hls',
        label: 'Official',
        viaProxy: false,
        loop: false,
      })
      await engine.load('commentary', {
        input: 'commentary-test',
        url: 'app://app/buffer/sess1/commentary/gen-com/index.m3u8',
        kind: 'hls',
        label: 'Commentary',
        viaProxy: false,
        loop: false,
      })

      const offVideo = engine.element('official')
      const comVideo = engine.element('commentary')
      const setVideoProps = (
        video: HTMLVideoElement,
        props: { currentTime: number; paused: boolean; seeking: boolean; playbackRate: number; readyState: number },
      ) => {
        Object.defineProperty(video, 'currentTime', { value: props.currentTime, configurable: true, writable: true })
        Object.defineProperty(video, 'paused', { value: props.paused, configurable: true })
        Object.defineProperty(video, 'seeking', { value: props.seeking, configurable: true })
        Object.defineProperty(video, 'playbackRate', { value: props.playbackRate, configurable: true, writable: true })
        Object.defineProperty(video, 'readyState', { value: props.readyState, configurable: true })
        video.dispatchEvent(new Event('loadedmetadata'))
      }

      setVideoProps(offVideo, { currentTime: 21.45, paused: false, seeking: false, playbackRate: 1, readyState: 4 })
      setVideoProps(comVideo, { currentTime: 40.82, paused: false, seeking: false, playbackRate: 1, readyState: 4 })

      // Before FRAG_CHANGED arrives, no anchor is available.
      expect(engine.castAnchorPair()).toBeNull()

      instances[0]!.emit(FakeHls.Events.FRAG_CHANGED, { frag: { sn: 10, start: 20.0, duration: 2.0, cc: 0 } })
      instances[1]!.emit(FakeHls.Events.FRAG_CHANGED, { frag: { sn: 20, start: 40.0, duration: 2.0, cc: 0 } })

      const pair = engine.castAnchorPair(() => 1234)
      expect(pair).not.toBeNull()
      expect(pair!.sampledAtMs).toBe(1234)
      expect(pair!.official).toMatchObject({
        role: 'official',
        generation: 'gen-off',
        sequence: 10,
        cc: 0,
      })
      expect(pair!.official.inSegmentOffset).toBeCloseTo(1.45, 5)
      expect(pair!.commentary).toMatchObject({
        role: 'commentary',
        generation: 'gen-com',
        sequence: 20,
        cc: 0,
      })
      expect(pair!.commentary.inSegmentOffset).toBeCloseTo(0.82, 5)

      // Gate: strict default rejects playbackRate !== 1, while active cast allowMicroRateNudge bridges gentle nudges (<=0.08)
      setVideoProps(offVideo, { currentTime: 21.45, paused: false, seeking: false, playbackRate: 1.05, readyState: 4 })
      offVideo.dispatchEvent(new Event('ratechange'))
      expect(engine.castAnchorPair()).toBeNull()
      expect(engine.castAnchorPair(undefined, { allowMicroRateNudge: true })).not.toBeNull()

      // Larger catchup rate (1.25x) is rejected even with allowMicroRateNudge
      setVideoProps(offVideo, { currentTime: 21.45, paused: false, seeking: false, playbackRate: 1.25, readyState: 4 })
      offVideo.dispatchEvent(new Event('ratechange'))
      expect(engine.castAnchorPair(undefined, { allowMicroRateNudge: true })).toBeNull()

      // Recovering back to 1.0x seamlessly resumes sampling and tolerates slight fragment-edge overrun (0.15s) before next FRAG_CHANGED
      setVideoProps(offVideo, { currentTime: 22.15, paused: false, seeking: false, playbackRate: 1, readyState: 4 })
      offVideo.dispatchEvent(new Event('ratechange'))
      const recovered = engine.castAnchorPair()
      expect(recovered).not.toBeNull()
      expect(recovered!.official.inSegmentOffset).toBeCloseTo(2.0, 5)

      // Gate: seeking rejects sampling
      setVideoProps(offVideo, { currentTime: 21.45, paused: false, seeking: true, playbackRate: 1, readyState: 4 })
      expect(engine.castAnchorPair()).toBeNull()

      // Gate: currentTime far outside fragment bounds rejects stale fragment
      setVideoProps(offVideo, { currentTime: 22.8, paused: false, seeking: false, playbackRate: 1, readyState: 4 })
      expect(engine.castAnchorPair()).toBeNull()
    } finally {
      engine.dispose()
    }
  })
})
