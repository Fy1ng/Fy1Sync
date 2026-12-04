import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BufferState } from '../../electron/bufferManager'
import { hlsLoader } from '../media/hlsController'
import { primeMediaElement } from '../test/setup'
import { apiClient } from './apiClient'
import { Session } from './session'
import type { MediaDescriptor } from '../core/types'

let session: Session | undefined
const originalHlsLoad = hlsLoader.load
afterEach(() => {
  session?.dispose()
  session = undefined
  hlsLoader.load = originalHlsLoad
  vi.restoreAllMocks()
})

function subscribe(): (state: BufferState) => void {
  let receive!: (state: BufferState) => void
  vi.spyOn(apiClient, 'subscribeBuffer').mockImplementation(listener => {
    receive = listener
    return () => {}
  })
  session = new Session({ storage: { getItem: () => null, setItem() {} }, createSampler: () => null })
  return receive
}

describe('adaptive buffer notices', () => {
  it('translates a structured fallback into the existing notice strip and avoids repeated status spam', () => {
    const receive = subscribe()
    const state: BufferState = {
      role: 'official', state: 'reconnecting', seconds: 12,
      notice: { code: 'youtube-adaptive-fallback', fromHeight: 1440, toHeight: 1080 },
    }
    receive(state)
    receive({ ...state, state: 'buffering', seconds: 14 })
    receive({ ...state, state: 'ready', seconds: 18 })
    const snapshot = session!.flush()
    expect(snapshot.notices).toHaveLength(1)
    expect(snapshot.notices[0]).toMatchObject({ kind: 'warn', text: '1440p 取流失败，已回退到 1080p' })
    expect(snapshot.buffers.official).toMatchObject({ state: 'ready', seconds: 18 })
  })

  it('allows a new fallback after a restart and does not invent a warning for ordinary HLS state', () => {
    const receive = subscribe()
    const state: BufferState = {
      role: 'official', state: 'ready', seconds: 12,
      notice: { code: 'youtube-adaptive-fallback', fromHeight: 2160, toHeight: 720 },
    }
    receive({ role: 'official', state: 'ready', seconds: 8 })
    expect(session!.flush().notices).toHaveLength(0)
    receive(state)
    receive({ role: 'official', state: 'starting', seconds: 0 })
    receive(state)
    expect(session!.flush().notices).toHaveLength(2)
    expect(session!.snapshot.notices[0]?.text).toBe('2160p 取流失败，已回退到 720p')
  })

  it('updates displayed source quality to the best matching HLS option without reloading media', async () => {
    const receive = subscribe()
    const descriptor: MediaDescriptor = {
      kind: 'progressive', url: 'app://app/buffer/session/official/capability/index.m3u8',
      input: 'https://www.youtube.com/watch?v=abcdefghijk', label: 'YouTube 直播', platform: 'youtube',
      viaProxy: false, loop: false, sourceQuality: '308', sourceQualities: [
        { id: '308', label: '1440p60', adaptive: true, height: 1440, fps: 60 },
        { id: '399', label: '1080p60 自适应', adaptive: true, height: 1080, fps: 60 },
        { id: '299', label: '1080p', height: 1080, fps: 30 },
        { id: '301', label: '1080p60', height: 1080, fps: 60 },
      ],
    }
    await session!.loadSource('official', descriptor)
    const element = session!.engine.element('official')
    element.currentTime = 123
    await element.play()
    const load = vi.spyOn(session!.engine, 'load')
    receive({
      role: 'official', state: 'ready', seconds: 30,
      notice: { code: 'youtube-adaptive-fallback', fromHeight: 1440, toHeight: 1080 },
    })
    const actual = session!.flush().media.official.descriptor
    expect(actual?.sourceQuality).toBe('301')
    expect(actual?.url).toBe(descriptor.url)
    expect(session!.engine.getState().official.descriptor).toBe(descriptor)
    expect(descriptor.sourceQuality).toBe('308')
    expect(element.currentTime).toBe(123)
    expect(element.paused).toBe(false)
    expect(load).not.toHaveBeenCalled()

    const switchQuality = vi.spyOn(apiClient, 'switchQuality').mockResolvedValue({
      ok: false, code: 'test-refusal', message: '测试拒绝',
    })
    await session!.changeSourceQuality('official', '301')
    expect(switchQuality).not.toHaveBeenCalled()
    await session!.changeSourceQuality('official', '308')
    expect(switchQuality).toHaveBeenCalledWith('official', '308')
  })

  it('does not guess a fallback quality when the current rendition or target height does not match', async () => {
    const receive = subscribe()
    await session!.loadSource('official', {
      kind: 'progressive', url: 'app://app/buffer/session/official/capability/index.m3u8',
      input: 'https://www.youtube.com/watch?v=abcdefghijk', label: 'YouTube 直播',
      viaProxy: false, loop: false, sourceQuality: '308', sourceQualities: [
        { id: '308', label: '1440p60', adaptive: true, height: 1440, fps: 60 },
        { id: '301', label: '1080p60', height: 1080, fps: 60 },
      ],
    })
    for (const [fromHeight, toHeight] of [[2160, 1080], [1440, 720]]) {
      receive({ role: 'official', state: 'ready', seconds: 30,
        notice: { code: 'youtube-adaptive-fallback', fromHeight: fromHeight!, toHeight: toHeight! } })
      expect(session!.flush().media.official.descriptor?.sourceQuality).toBe('308')
    }
  })

  it('revives an errored local buffer attachment automatically once the backend buffer returns to ready', async () => {
    const receive = subscribe()
    const descriptor: MediaDescriptor = {
      kind: 'progressive', url: 'app://app/buffer/session/official/capability/index.m3u8',
      input: 'https://www.youtube.com/watch?v=abcdefghijk', label: 'YouTube 直播', platform: 'youtube',
      viaProxy: false, loop: false,
    }
    await session!.loadSource('official', descriptor)
    await session!.setPlaying(true)
    receive({ role: 'official', state: 'reconnecting', seconds: 8 })
    // Simulate fatal media/network error tearing down player during reconnect.
    const video = session!.engine.element('official')
    Object.defineProperty(video, 'error', { configurable: true, value: { code: 3, message: 'decode failed' } })
    video.dispatchEvent(new Event('error'))
    expect(session!.engine.getState().official.status).toBe('error')
    Object.defineProperty(video, 'error', { configurable: true, value: null })

    const load = vi.spyOn(session!.engine, 'load')
    receive({ role: 'official', state: 'ready', seconds: 14, hasVideo: true, completeSegments: 4 })
    await vi.waitFor(() => expect(load).toHaveBeenCalledWith('official', expect.objectContaining({ url: descriptor.url })))
    expect(session!.engine.getState().official.status).not.toBe('error')
  })

  it('enforces a 1080p downgrade floor on proxy instability and prompts for Huya official stream when 1080p still lags', async () => {
    let clock = 1_000
    let receive!: (state: BufferState) => void
    vi.spyOn(apiClient, 'subscribeBuffer').mockImplementation(listener => { receive = listener; return () => {} })
    const switchQuality = vi.spyOn(apiClient, 'switchQuality').mockResolvedValue({
      ok: true,
      value: {
        ok: true,
        stream: {
          platform: 'youtube',
          kind: 'progressive',
          url: 'app://app/buffer/session/official/next/index.m3u8',
          label: 'YouTube 直播',
          channel: 'abcdefghijk',
          requiresProxy: false,
          quality: '301',
          qualities: [
            { id: '308', label: '1440p60', adaptive: true, height: 1440, fps: 60 },
            { id: '301', label: '1080p60', height: 1080, fps: 60 },
            { id: '298', label: '720p60', height: 720, fps: 60 },
          ],
        },
      },
    })
    const feature = vi.spyOn(apiClient, 'feature').mockImplementation((async (method: string) => {
      if (method === 'findHuyaOfficialStream') {
        return {
          ok: true,
          value: {
            room: '825801',
            url: 'https://www.huya.com/825801',
            nickname: '完美世界电竞频道一',
            title: 'NIP vs Liquid PGL新加坡Major2026',
            tournament: 'PGL Major Singapore 2026',
          },
        }
      }
      return { ok: false, code: 'not-found', message: 'unused' }
    }) as typeof apiClient.feature)

    session = new Session({ storage: { getItem: () => null, setItem() {} }, now: () => clock })
    await session.loadSource('official', {
      kind: 'progressive',
      url: 'app://app/buffer/session/official/initial/index.m3u8',
      input: 'https://www.youtube.com/watch?v=abcdefghijk',
      sourceChannel: 'abcdefghijk',
      label: 'YouTube 直播',
      platform: 'youtube',
      viaProxy: false,
      loop: false,
      sourceQuality: '308',
      sourceQualities: [
        { id: '308', label: '1440p60', adaptive: true, height: 1440, fps: 60 },
        { id: '301', label: '1080p60', height: 1080, fps: 60 },
        { id: '298', label: '720p60', height: 720, fps: 60 },
      ],
    })

    // Two instability transitions on 1440p -> steps down to 1080p60, never 720p60.
    receive({ role: 'official', state: 'ready', seconds: 10 })
    clock += 5_000
    receive({ role: 'official', state: 'reconnecting', seconds: 8 })
    receive({ role: 'official', state: 'ready', seconds: 12 })
    clock += 5_000
    receive({ role: 'official', state: 'stalled', seconds: 10 })
    await vi.waitFor(() => expect(switchQuality).toHaveBeenCalledExactlyOnceWith('official', '301'))
    expect(feature).not.toHaveBeenCalledWith('findHuyaOfficialStream', expect.anything())

    // Wait for quality switch to settle at 1080p60, then lag twice more -> never drops to 720p60; prompts for Huya!
    await vi.waitFor(() => expect(session!.flush().qualityBusy.official).toBe(false))
    expect(session.flush().media.official.descriptor?.sourceQuality).toBe('301')

    receive({ role: 'official', state: 'ready', seconds: 10 })
    clock += 5_000
    receive({ role: 'official', state: 'reconnecting', seconds: 8 })
    receive({ role: 'official', state: 'ready', seconds: 12 })
    clock += 5_000
    receive({ role: 'official', state: 'reconnecting', seconds: 8 })

    await vi.waitFor(() => expect(session!.flush().huyaFallbackPrompt).toMatchObject({
      role: 'official',
      room: '825801',
      nickname: '完美世界电竞频道一',
      url: 'https://www.huya.com/825801',
    }))
    expect(switchQuality).toHaveBeenCalledTimes(1)

    // Dismissing hides the prompt and suppresses repeat queries for the same broadcast.
    session.dismissHuyaFallbackPrompt()
    expect(session.flush().huyaFallbackPrompt).toBeNull()
    clock += 5_000
    receive({ role: 'official', state: 'ready', seconds: 12 })
    clock += 5_000
    receive({ role: 'official', state: 'reconnecting', seconds: 8 })
    expect(session.flush().huyaFallbackPrompt).toBeNull()
  })

  it('lets hls.js attempt in-place recovery before reviving a healthy local buffer and clears applied rewind on revival', async () => {
    const instances: Array<{ emit: (event: string, data?: unknown) => void; recoverMediaError: ReturnType<typeof vi.fn> }> = []
    class FakeHls {
      static isSupported = () => true
      static Events = {
        MANIFEST_PARSED: 'manifest', LEVEL_LOADED: 'playlist', LEVEL_SWITCHING: 'switching',
        LEVEL_SWITCHED: 'switched', FRAG_CHANGED: 'changed', FRAG_LOADING: 'loading',
        FRAG_LOADED: 'loaded', FRAG_BUFFERED: 'buffered', ERROR: 'error',
      }
      static ErrorTypes = { NETWORK_ERROR: 'networkError', MEDIA_ERROR: 'mediaError' }
      handlers = new Map<string, (event: string, data: unknown) => void>()
      levels = []
      currentLevel = -1
      nextLevel = -1
      autoLevelEnabled = true
      liveSyncPosition = null
      recoverMediaError = vi.fn()
      constructor() { instances.push(this) }
      on(event: string, handler: (event: string, data: unknown) => void) { this.handlers.set(event, handler) }
      emit(event: string, data: unknown = {}) { this.handlers.get(event)?.(event, data) }
      loadSource() {}
      attachMedia() {}
      destroy() {}
      startLoad() {}
    }
    hlsLoader.load = async () => ({ default: FakeHls }) as unknown as Awaited<ReturnType<typeof hlsLoader.load>>

    const receive = subscribe()
    const descriptor: MediaDescriptor = {
      kind: 'hls', url: 'app://app/buffer/session/official/cap/index.m3u8',
      input: 'https://www.youtube.com/watch?v=abcdefghijk', label: 'YouTube 直播', platform: 'youtube',
      viaProxy: false, loop: false,
    }
    await session!.loadSource('official', descriptor)
    await session!.loadSource('commentary', {
      kind: 'progressive', url: 'https://example.test/c.mp4', input: 'c', label: '解说', viaProxy: false, loop: false,
    })
    primeMediaElement(session!.engine.element('official'), { duration: Infinity, seekableStart: 0, seekableEnd: 110, currentTime: 100 })
    primeMediaElement(session!.engine.element('commentary'), { duration: 600, currentTime: 100 })
    await session!.applyOffset(5)
    expect(session!.flush().appliedRewind.official).toBe(5)
    receive({ role: 'official', state: 'ready', seconds: 20 })
    await session!.setPlaying(true)

    const loadSpy = vi.spyOn(session!.engine, 'load')
    vi.useFakeTimers()
    try {
      // First fatal MEDIA_ERROR triggers hls.js lightweight recovery (recovering: true); local buffer must NOT be revived.
      instances[0]!.emit('error', { fatal: true, type: 'mediaError', details: 'bufferStalledError' })
      expect(instances[0]!.recoverMediaError).toHaveBeenCalledTimes(1)
      expect(session!.engine.getState().official.error?.recovering).toBe(true)
      expect(loadSpy).not.toHaveBeenCalled()

      // Once the 6 s hls.js recovery watchdog expires without playback resuming, Session revives and clears applied[role].
      await vi.advanceTimersByTimeAsync(6_000)
      for (let i = 0; i < 10; i += 1) await Promise.resolve()
      expect(loadSpy).toHaveBeenCalledTimes(1)
      expect(session!.flush().appliedRewind.official).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('honors a user pause click while reviveLocalBuffer is in flight', async () => {
    const receive = subscribe()
    const descriptor: MediaDescriptor = {
      kind: 'progressive', url: 'app://app/buffer/session/official/cap/index.m3u8',
      input: 'https://www.youtube.com/watch?v=abcdefghijk', label: 'YouTube 直播', platform: 'youtube',
      viaProxy: false, loop: false,
    }
    await session!.loadSource('official', descriptor)
    await session!.setPlaying(true)
    receive({ role: 'official', state: 'reconnecting', seconds: 8 })
    const video = session!.engine.element('official')
    Object.defineProperty(video, 'error', { configurable: true, value: { code: 3, message: 'decode failed' } })
    video.dispatchEvent(new Event('error'))
    Object.defineProperty(video, 'error', { configurable: true, value: null })

    let releaseLoad!: () => void
    const realLoad = session!.engine.load.bind(session!.engine)
    vi.spyOn(session!.engine, 'load').mockImplementationOnce(async (role, desc) => {
      await new Promise<void>(resolve => { releaseLoad = resolve })
      return realLoad(role, desc)
    })

    receive({ role: 'official', state: 'ready', seconds: 14, hasVideo: true, completeSegments: 4 })
    await Promise.resolve()
    // User pauses while buffer revival reload is pending.
    await session!.setPlaying(false)
    const playSpy = vi.spyOn(video, 'play')
    releaseLoad()
    await vi.waitFor(() => expect(session!.engine.getState().official.status).not.toBe('error'))
    expect(playSpy).not.toHaveBeenCalled()
    expect(video.paused).toBe(true)
  })

  it('ignores late stopBuffer events after switching to a local file source', async () => {
    const receive = subscribe()
    await session!.loadSource('official', {
      kind: 'progressive', url: 'app://app/buffer/session/official/cap/index.m3u8',
      input: 'https://www.youtube.com/watch?v=abcdefghijk', label: 'YouTube 直播', platform: 'youtube',
      viaProxy: false, loop: false,
    })
    receive({ role: 'official', state: 'ready', seconds: 20 })
    expect(session!.flush().buffers.official?.state).toBe('ready')

    await session!.loadSource('official', {
      kind: 'file', url: 'app://app/file/clip.mp4',
      input: 'clip.mp4', label: '本地视频', viaProxy: false, loop: false,
    })
    expect(session!.flush().buffers.official).toBeNull()

    // Late IPC buffer events from the stopped previous source must be discarded.
    receive({ role: 'official', state: 'stopped', seconds: 0 })
    receive({ role: 'official', state: 'reconnecting', seconds: 0 })
    expect(session!.flush().buffers.official).toBeNull()
  })

  it('formats same-height YouTube codec fallback notices accurately by toCodec while keeping cross-height wording intact', () => {
    const receive = subscribe()
    receive({
      role: 'official', state: 'ready', seconds: 10,
      notice: { code: 'youtube-adaptive-fallback', fromHeight: 1080, toHeight: 1080, toCodec: 'h264' },
    })
    expect(session!.flush().notices[0]?.text).toBe('1080p 省流编码取流失败，已回退到兼容 H.264 直播流')

    receive({
      role: 'official', state: 'ready', seconds: 12,
      notice: { code: 'youtube-adaptive-fallback', fromHeight: 1080, toHeight: 1080, toCodec: 'vp9' },
    })
    expect(session!.flush().notices[0]?.text).toBe('1080p 省流编码取流失败，已回退到兼容 VP9 直播流')

    receive({
      role: 'official', state: 'ready', seconds: 14,
      notice: { code: 'youtube-adaptive-fallback', fromHeight: 1080, toHeight: 1080 },
    })
    expect(session!.flush().notices[0]?.text).toBe('1080p 省流编码取流失败，已回退到同画质兼容直播流')

    receive({
      role: 'official', state: 'ready', seconds: 16,
      notice: { code: 'youtube-adaptive-fallback', fromHeight: 1440, toHeight: 1080, toCodec: 'h264' },
    })
    expect(session!.flush().notices[0]?.text).toBe('1440p 取流失败，已回退到 1080p')
  })

  it('rejects out-of-order stale generation ready(2, VP9) after buffering(3, H.264) and remounts gen 3 once on ready(3)', async () => {
    const receive = subscribe()
    const url = 'app://app/buffer/session/official/genA/index.m3u8'
    await session!.loadSource('official', {
      kind: 'hls', url,
      input: 'https://www.youtube.com/watch?v=abcdefghijk', label: 'YouTube 直播', platform: 'youtube',
      viaProxy: false, loop: false, sourceQuality: '399', videoCodec: 'av1', bufferGeneration: 1,
      sourceQualities: [
        { id: '399', label: '1080p60', height: 1080, fps: 60, adaptive: true, videoCodec: 'av1' },
        { id: '301', label: '1080p60', height: 1080, fps: 60 },
      ],
    }, { skipYoutubeCodecRecovery: true })
    const loadSpy = vi.spyOn(session!.engine, 'load')
    const patchSpy = vi.spyOn(session!.engine, 'patchDescriptor')

    // buffering(3, H.264) arrives first: records pending remount target gen=3 without patching descriptor or remounting yet.
    receive({
      role: 'official', state: 'buffering', seconds: 12, url,
      notice: { code: 'youtube-adaptive-fallback', fromHeight: 1080, toHeight: 1080, toCodec: 'h264' },
      stream: { quality: '301', videoCodec: undefined, bufferGeneration: 3 },
    })
    expect(loadSpy).not.toHaveBeenCalled()
    expect(patchSpy).not.toHaveBeenCalled()
    expect(session!.engine.getState().official.descriptor).toMatchObject({ videoCodec: 'av1', bufferGeneration: 1 })

    // Out-of-order stale ready(2, VP9) arrives: MUST be rejected completely (no remount, no patch, no stale notice).
    receive({
      role: 'official', state: 'ready', seconds: 12, url,
      notice: { code: 'youtube-adaptive-fallback', fromHeight: 1080, toHeight: 1080, toCodec: 'vp9' },
      stream: { quality: '616', videoCodec: 'vp9', bufferGeneration: 2 },
    })
    await Promise.resolve()
    expect(loadSpy).not.toHaveBeenCalled()
    expect(patchSpy).not.toHaveBeenCalled()
    expect(session!.flush().notices.filter(n => n.text.includes('VP9'))).toHaveLength(0)

    // Matching ready(3, H.264) arrives: remounts gen 3 cleanly ONCE.
    receive({
      role: 'official', state: 'ready', seconds: 14, url,
      notice: { code: 'youtube-adaptive-fallback', fromHeight: 1080, toHeight: 1080, toCodec: 'h264' },
      stream: { quality: '301', videoCodec: undefined, bufferGeneration: 3 },
    })
    await vi.waitFor(() => expect(loadSpy).toHaveBeenCalledTimes(1))
    expect(loadSpy).toHaveBeenCalledWith('official', expect.objectContaining({
      url, sourceQuality: '301', videoCodec: undefined, bufferGeneration: 3,
    }))
  })

  it('prevents A (reviveLocalBuffer AV1 immediate error) from calling resolve when B ready(2) or buffering(2) is deferred', async () => {
    const receive = subscribe()
    const url = 'app://app/buffer/session/official/same/index.m3u8'
    const resolveSpy = vi.spyOn(apiClient, 'resolve')

    // Case 1: B's ready(2, H.264) arrives while A's reviveLocalBuffer(gen=1, AV1) is in flight and errors.
    await session!.loadSource('official', {
      kind: 'hls', url,
      input: 'https://www.youtube.com/watch?v=abcdefghijk', label: 'YouTube 直播', platform: 'youtube',
      viaProxy: false, loop: false, sourceQuality: '301', bufferGeneration: 0,
    }, { skipYoutubeCodecRecovery: true })
    let releaseA!: () => void
    const realLoad = session!.engine.load.bind(session!.engine)
    const loadSpy = vi.spyOn(session!.engine, 'load').mockImplementationOnce(async (role, desc) => {
      await new Promise<void>(resolve => { releaseA = resolve })
      await realLoad(role, desc)
      const video = session!.engine.element(role)
      Object.defineProperty(video, 'error', { configurable: true, value: { code: 3, message: 'av1 decode error' } })
      video.dispatchEvent(new Event('error'))
      Object.defineProperty(video, 'error', { configurable: true, value: null })
    })

    // Trigger A via ready(1, AV1) codec change.
    receive({
      role: 'official', state: 'ready', seconds: 10, url,
      stream: { quality: '399', videoCodec: 'av1', bufferGeneration: 1 },
    })
    await Promise.resolve()
    // While A is loading, B's ready(2, H.264) arrives and is deferred.
    receive({
      role: 'official', state: 'ready', seconds: 12, url,
      stream: { quality: '301', videoCodec: undefined, bufferGeneration: 2 },
    })
    releaseA()
    await vi.waitFor(() => expect(loadSpy).toHaveBeenCalledTimes(2))
    await new Promise<void>(resolve => setTimeout(resolve, 20))
    expect(resolveSpy).not.toHaveBeenCalled()
    expect(session!.engine.getState().official.descriptor).toMatchObject({ bufferGeneration: 2, videoCodec: undefined })

    // Case 2: B's buffering(4, H.264) arrives while A2's reviveLocalBuffer(gen=3, AV1) is in flight and errors.
    let releaseA2!: () => void
    loadSpy.mockImplementationOnce(async (role, desc) => {
      await new Promise<void>(resolve => { releaseA2 = resolve })
      await realLoad(role, desc)
      const video = session!.engine.element(role)
      Object.defineProperty(video, 'error', { configurable: true, value: { code: 3, message: 'av1 decode error' } })
      video.dispatchEvent(new Event('error'))
      Object.defineProperty(video, 'error', { configurable: true, value: null })
    })
    receive({
      role: 'official', state: 'ready', seconds: 14, url,
      stream: { quality: '399', videoCodec: 'av1', bufferGeneration: 3 },
    })
    await Promise.resolve()
    // B's buffering(4, H.264) is deferred, then flushed into pendingCodecFallbackRemount (not ready yet).
    receive({
      role: 'official', state: 'buffering', seconds: 16, url,
      stream: { quality: '301', videoCodec: undefined, bufferGeneration: 4 },
    })
    releaseA2()
    await new Promise<void>(resolve => setTimeout(resolve, 30))
    // A2 MUST NOT start YouTube codec recovery while B(gen=4) is pending!
    expect(resolveSpy).not.toHaveBeenCalled()
    expect(loadSpy).toHaveBeenCalledTimes(3)

    // Subsequent ready(4, H.264) mounts B ONCE.
    receive({
      role: 'official', state: 'ready', seconds: 18, url,
      stream: { quality: '301', videoCodec: undefined, bufferGeneration: 4 },
    })
    await vi.waitFor(() => expect(loadSpy).toHaveBeenCalledTimes(4))
    expect(resolveSpy).not.toHaveBeenCalled()
    expect(session!.engine.getState().official.descriptor).toMatchObject({ bufferGeneration: 4, videoCodec: undefined })
  })

  it('auto-falls back AV1 -> VP9 -> H.264 on immediate loadSource error and on background reviveLocalBuffer decode failure within 2 attempts', async () => {
    const receive = subscribe()
    const resolveSpy = vi.spyOn(apiClient, 'resolve')
      .mockResolvedValueOnce({
        ok: true,
        value: {
          ok: true,
          stream: {
            platform: 'youtube', kind: 'hls', channel: 'abcdefghijk', label: 'YouTube 直播', requiresProxy: false,
            url: 'app://app/buffer/session/official/vp9/index.m3u8',
            quality: '303', videoCodec: 'vp9', bufferGeneration: 2,
            qualities: [
              { id: '303', label: '1080p60', height: 1080, fps: 60, adaptive: true, videoCodec: 'vp9' },
              { id: '301', label: '1080p60', height: 1080, fps: 60 },
            ],
          },
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        value: {
          ok: true,
          stream: {
            platform: 'youtube', kind: 'hls', channel: 'abcdefghijk', label: 'YouTube 直播', requiresProxy: false,
            url: 'app://app/buffer/session/official/h264/index.m3u8',
            quality: '301', bufferGeneration: 3,
            qualities: [{ id: '301', label: '1080p60', height: 1080, fps: 60 }],
          },
        },
      })

    const realLoad = session!.engine.load.bind(session!.engine)
    vi.spyOn(session!.engine, 'load').mockImplementation(async (role, desc) => {
      await realLoad(role, desc)
      if (desc.videoCodec === 'av1' || desc.videoCodec === 'vp9') {
        const video = session!.engine.element(role)
        Object.defineProperty(video, 'error', { configurable: true, value: { code: 3, message: 'codec unsupported' } })
        video.dispatchEvent(new Event('error'))
        Object.defineProperty(video, 'error', { configurable: true, value: null })
      }
    })

    // 1. loadSource immediate status === 'error' on AV1 -> steps AV1 -> VP9 -> H.264 cleanly in 2 attempts.
    await session!.loadSource('official', {
      kind: 'hls', url: 'app://app/buffer/session/official/av1/index.m3u8',
      input: 'https://www.youtube.com/watch?v=abcdefghijk', label: 'YouTube 直播', platform: 'youtube',
      viaProxy: false, loop: false, sourceQuality: '399', videoCodec: 'av1', bufferGeneration: 1,
      sourceQualities: [
        { id: '399', label: '1080p60', height: 1080, fps: 60, adaptive: true, videoCodec: 'av1' },
        { id: '301', label: '1080p60', height: 1080, fps: 60 },
      ],
    })
    await vi.waitFor(() => expect(resolveSpy).toHaveBeenCalledTimes(2))
    expect(resolveSpy.mock.calls[0]).toEqual([
      'https://www.youtube.com/watch?v=abcdefghijk', 'youtube', 'official', '1080p60', true, undefined, ['av1'],
    ])
    expect(resolveSpy.mock.calls[1]).toEqual([
      'https://www.youtube.com/watch?v=abcdefghijk', 'youtube', 'official', '1080p60', true, undefined, ['av1', 'vp9'],
    ])
    await vi.waitFor(() => expect(session!.engine.getState().official.descriptor).toMatchObject({
      sourceQuality: '301', videoCodec: undefined, bufferGeneration: 3,
    }))

    // 2. Background reconnect via reviveLocalBuffer mounting AV1 that fails -> also auto-recovers within budget.
    resolveSpy.mockResolvedValueOnce({
      ok: true,
      value: {
        ok: true,
        stream: {
          platform: 'youtube', kind: 'hls', channel: 'abcdefghijk', label: 'YouTube 直播', requiresProxy: false,
          url: 'app://app/buffer/session/official/h264-bg/index.m3u8',
          quality: '301', bufferGeneration: 5,
          qualities: [{ id: '301', label: '1080p60', height: 1080, fps: 60 }],
        },
      },
    })
    receive({
      role: 'official', state: 'ready', seconds: 20,
      url: 'app://app/buffer/session/official/av1-bg/index.m3u8',
      stream: { quality: '399', videoCodec: 'av1', bufferGeneration: 4 },
    })
    await vi.waitFor(() => expect(resolveSpy).toHaveBeenCalledTimes(3))
    expect(resolveSpy.mock.calls[2]?.[6]).toEqual(['av1'])
    await vi.waitFor(() => expect(session!.engine.getState().official.descriptor).toMatchObject({
      sourceQuality: '301', videoCodec: undefined, bufferGeneration: 5,
    }))
  })

  it('does not reset YouTube codec recovery budget or oscillate exclusions when resolve delivers its own ready event before resolving', async () => {
    const receive = subscribe()
    const exclusionsSeen: Array<unknown> = []
    let gen = 1
    const resolveSpy = vi.spyOn(apiClient, 'resolve').mockImplementation(async (_input, _platform, _role, _quality, _adaptive, _direct, exclude) => {
      exclusionsSeen.push(exclude ? [...exclude] : [])
      const nextGen = ++gen
      const excludedSet = new Set(exclude ?? [])
      if (!excludedSet.has('vp9')) {
        const vp9Url = `app://app/buffer/session/official/vp9-${nextGen}/index.m3u8`
        // Deliver this resolve's OWN ready event BEFORE the resolve promise returns!
        receive({
          role: 'official', state: 'ready', seconds: 12, url: vp9Url,
          stream: { quality: '303', videoCodec: 'vp9', bufferGeneration: nextGen },
        })
        return {
          ok: true,
          value: {
            ok: true,
            stream: {
              platform: 'youtube', kind: 'hls', channel: 'abcdefghijk', label: 'YouTube 直播', requiresProxy: false,
              url: vp9Url, quality: '303', videoCodec: 'vp9', bufferGeneration: nextGen,
              qualities: [
                { id: '303', label: '1080p60', height: 1080, fps: 60, adaptive: true, videoCodec: 'vp9' },
                { id: '301', label: '1080p60', height: 1080, fps: 60 },
              ],
            },
          },
        }
      }
      const h264Url = `app://app/buffer/session/official/h264-${nextGen}/index.m3u8`
      receive({
        role: 'official', state: 'ready', seconds: 14, url: h264Url,
        stream: { quality: '301', videoCodec: undefined, bufferGeneration: nextGen },
      })
      return {
        ok: true,
        value: {
          ok: true,
          stream: {
            platform: 'youtube', kind: 'hls', channel: 'abcdefghijk', label: 'YouTube 直播', requiresProxy: false,
            url: h264Url, quality: '301', bufferGeneration: nextGen,
            qualities: [{ id: '301', label: '1080p60', height: 1080, fps: 60 }],
          },
        },
      }
    })

    const realLoad = session!.engine.load.bind(session!.engine)
    vi.spyOn(session!.engine, 'load').mockImplementation(async (role, desc) => {
      await realLoad(role, desc)
      if (desc.videoCodec === 'av1' || desc.videoCodec === 'vp9') {
        const video = session!.engine.element(role)
        Object.defineProperty(video, 'error', { configurable: true, value: { code: 3, message: 'decode failed' } })
        video.dispatchEvent(new Event('error'))
        Object.defineProperty(video, 'error', { configurable: true, value: null })
      }
    })

    await session!.loadSource('official', {
      kind: 'hls', url: 'app://app/buffer/session/official/av1-1/index.m3u8',
      input: 'https://www.youtube.com/watch?v=abcdefghijk', label: 'YouTube 直播', platform: 'youtube',
      viaProxy: false, loop: false, sourceQuality: '399', videoCodec: 'av1', bufferGeneration: 1,
      sourceQualities: [
        { id: '399', label: '1080p60', height: 1080, fps: 60, adaptive: true, videoCodec: 'av1' },
        { id: '301', label: '1080p60', height: 1080, fps: 60 },
      ],
    })

    await vi.waitFor(() => expect(session!.engine.getState().official.descriptor).toMatchObject({
      sourceQuality: '301', videoCodec: undefined,
    }))
    await new Promise<void>(resolve => setTimeout(resolve, 40))
    expect(resolveSpy).toHaveBeenCalledTimes(2)
    expect(exclusionsSeen).toEqual([['av1'], ['av1', 'vp9']])
  })
})
