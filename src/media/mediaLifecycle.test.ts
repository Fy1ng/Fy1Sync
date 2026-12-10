import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MediaDescriptor } from '../core/types'
import { primeMediaElement } from '../test/setup'
import { attachMedia, computeHlsBufferLimits, hlsLoader } from './hlsController'
import { IndependentMedia } from './independentMedia'
import { MediaEngine } from './mediaEngine'

function descriptor(url: string, kind: MediaDescriptor['kind'] = 'progressive'): MediaDescriptor {
  return { url, input: url, kind, label: '测试片源', loop: false, viaProxy: false }
}

function moduleFixture(supported = true) {
  const instances: FakeHls[] = []
  class FakePlaylistLoader {
    context: unknown = null
    stats = {}
    destroy = vi.fn()
    abort = vi.fn()
    load(context: { url: string; type: string }, _config: unknown, callbacks: { onSuccess: (...args: any[]) => void }) {
      this.context = context
      callbacks.onSuccess({ url: context.url, data: '#EXTM3U\n#EXT-X-TARGETDURATION:5\n#EXTINF:5,\nsegment.m4s\n' }, this.stats, context, {})
    }
  }
  class FakeHls {
    static DefaultConfig = { loader: FakePlaylistLoader }
    static isSupported = () => supported
    static Events = { MANIFEST_PARSED: 'manifestParsed', LEVEL_LOADED: 'levelLoaded', LEVEL_SWITCHED: 'levelSwitched', ERROR: 'error' }
    static ErrorTypes = { NETWORK_ERROR: 'networkError', MEDIA_ERROR: 'mediaError' }
    handlers = new Map<string, (...args: any[]) => void>()
    levels: unknown[] = []
    media: HTMLVideoElement | null = null
    currentLevel = -1
    nextLevel = -1
    liveSyncPosition: number | null = null
    startLoad = vi.fn()
    stopLoad = vi.fn()
    recoverMediaError = vi.fn()
    destroy = vi.fn(() => { this.media?.removeAttribute('src'); this.media = null })
    constructor(readonly config: { pLoader?: typeof FakePlaylistLoader; maxBufferSize?: number } = {}) { instances.push(this) }
    on(event: string, handler: (...args: any[]) => void) { this.handlers.set(event, handler) }
    loadSource() {}
    attachMedia(video: HTMLVideoElement) { this.media = video; video.src = 'blob:fixture-hls' }
    error(type = 'mediaError', fatal = true, details = 'fixtureError') { this.handlers.get('error')?.('error', { type, fatal, details }) }
  }
  return { instances, module: { default: FakeHls } as unknown as Awaited<ReturnType<typeof hlsLoader.load>> }
}

const originalLoader = hlsLoader.load
const engines: MediaEngine[] = []
function engine() { const result = new MediaEngine(); engines.push(result); return result }
afterEach(() => {
  for (const instance of engines.splice(0)) instance.dispose()
  hlsLoader.load = originalLoader
})

describe('media attachment ownership', () => {
  it.each([true, false])('uses the normal media reload path without rewriting external manifests: local=%s', async local => {
    const fixture = moduleFixture()
    hlsLoader.load = async () => fixture.module
    const player = engine()
    await player.load('official', { ...descriptor(local ? 'app://app/buffer/fixture/index.m3u8' : 'https://example.test/live.m3u8', 'hls'), platform: 'youtube' })
    const hls = fixture.instances[0]!
    hls.levels = [{ height: 1440, width: 2560, bitrate: 5_000_000 }]
    hls.handlers.get('manifestParsed')?.('manifestParsed', {})
    const Loader = hls.config.pLoader ?? fixture.module.default.DefaultConfig.loader
    const loader = new Loader({} as never)
    const onSuccess = vi.fn()
    const url = local ? 'app://app/buffer/fixture/index.m3u8' : 'https://example.test/live.m3u8'
    loader.load({ url, type: 'manifest' } as never, {} as never, { onSuccess } as never)
    const initial = onSuccess.mock.calls[0]![0].data as string
    expect(initial.includes('#EXT-X-STREAM-INF:')).toBe(local)
    if (local) expect(initial).toContain(url)
    loader.load({ url, type: 'level' } as never, {} as never, { onSuccess } as never)
    expect(onSuccess.mock.calls[1]![0].data).toContain('#EXTINF:5,')
    await Promise.resolve()
    expect(hls.currentLevel).toBe(-1)
  })

  it('still selects the highest rendition when an upstream manifest has multiple levels', async () => {
    const fixture = moduleFixture()
    hlsLoader.load = async () => fixture.module
    const player = engine()
    await player.load('official', { ...descriptor('https://example.test/master.m3u8', 'hls'), platform: 'youtube' })
    const hls = fixture.instances[0]!
    hls.levels = [{ height: 720, width: 1280, bitrate: 1_000_000 }, { height: 1440, width: 2560, bitrate: 5_000_000 }]
    hls.handlers.get('manifestParsed')?.('manifestParsed', {})
    await Promise.resolve()
    expect(hls.currentLevel).toBe(1)
  })

  it('keeps commentary streams on ABR instead of forcing the highest rendition on YouTube/Twitch', async () => {
    const fixture = moduleFixture()
    hlsLoader.load = async () => fixture.module
    const player = engine()
    await player.load('commentary', { ...descriptor('https://example.test/commentary-master.m3u8', 'hls'), platform: 'twitch' })
    const hls = fixture.instances[0]!
    hls.levels = [{ height: 720, width: 1280, bitrate: 1_500_000 }, { height: 1080, width: 1920, bitrate: 6_000_000 }]
    hls.handlers.get('manifestParsed')?.('manifestParsed', {})
    await Promise.resolve()
    expect(hls.currentLevel).toBe(-1)
  })

  it.each(['hlsjs', 'native', 'rejected'] as const)('does not let a delayed %s loader replace or clear the newer file', async mode => {
    let resolve!: (module: Awaited<ReturnType<typeof hlsLoader.load>>) => void
    let reject!: (error: Error) => void
    hlsLoader.load = () => new Promise((yes, no) => { resolve = yes; reject = no })
    const fixture = moduleFixture(mode === 'hlsjs')
    const player = engine()
    const video = player.element('official')
    video.canPlayType = () => 'maybe'
    const pending = player.load('official', { ...descriptor('/old.m3u8', 'hls'), loop: true })
    await player.load('official', descriptor('/new.mp4'))
    if (mode === 'rejected') reject(new Error('old chunk failed'))
    else resolve(fixture.module)
    await pending
    expect(video.getAttribute('src')).toBe('/new.mp4')
    expect(video.loop).toBe(false)
    expect(player.getState().official.descriptor?.url).toBe('/new.mp4')
    expect(player.getState().official.error).toBeNull()
    expect(fixture.instances).toHaveLength(0)
  })

  it.each(['unload', 'dispose'] as const)('cancels the pending loader on %s without reviving the element', async action => {
    let resolve!: (module: Awaited<ReturnType<typeof hlsLoader.load>>) => void
    hlsLoader.load = () => new Promise(yes => { resolve = yes })
    const fixture = moduleFixture()
    const player = engine()
    const video = player.element('official')
    const pending = player.load('official', descriptor('/old.m3u8', 'hls'))
    if (action === 'unload') player.unload('official')
    else player.dispose()
    // Cancellation settles even if the shared module import has not returned.
    await pending
    resolve(fixture.module)
    await Promise.resolve()
    expect(video.getAttribute('src')).toBeNull()
    expect(fixture.instances).toHaveLength(0)
    if (action === 'unload') expect(player.getState().official.status).toBe('empty')
  })

  it('makes stale native attachment destruction harmless after supersession', async () => {
    const video = document.createElement('video')
    const first = await attachMedia(video, descriptor('/first.mp4'))
    const next = await attachMedia(video, descriptor('/next.mp4'))
    first.destroy()
    expect(video.getAttribute('src')).toBe('/next.mp4')
    next.destroy()
    expect(video.getAttribute('src')).toBeNull()
  })

  it('releases HLS before a newer native attachment and ignores its late callbacks', async () => {
    const fixture = moduleFixture()
    hlsLoader.load = async () => fixture.module
    const player = engine()
    await player.load('official', descriptor('/first.m3u8', 'hls'))
    const first = fixture.instances[0]!
    await player.load('official', descriptor('/next.mp4'))
    first.error()
    expect(first.destroy).toHaveBeenCalledTimes(1)
    expect(first.recoverMediaError).not.toHaveBeenCalled()
    expect(player.element('official').getAttribute('src')).toBe('/next.mp4')
    expect(player.getState().official.error).toBeNull()
  })

  it('does not let an already aborted attachment claim a working video', async () => {
    const video = document.createElement('video')
    const current = await attachMedia(video, descriptor('/current.mp4'))
    const cancelled = await attachMedia(video, descriptor('/cancelled.mp4'), {}, AbortSignal.abort())
    cancelled.destroy()
    expect(video.getAttribute('src')).toBe('/current.mp4')
    current.destroy()
  })
})

describe('native media failures', () => {
  it.each([[2, '读取'], [3, '解码'], [4, '格式']] as const)('reports native failure %s using a fixed classification', async (code, message) => {
    const player = engine()
    await player.load('official', descriptor('/broken.mp4'))
    const video = player.element('official')
    Object.defineProperty(video, 'error', { configurable: true, value: { code, message: 'Failed file C:\\Users\\PRIVATE_NAME\\video.mp4?token=PRIVATE_TOKEN' } })
    video.dispatchEvent(new Event('error'))
    expect(player.getState().official).toMatchObject({ status: 'error', error: { fatal: true, message: expect.stringContaining(message) } })
    expect(player.getState().official.error?.detail).toMatchObject({ code, message: expect.stringContaining('Failed file') })
    expect(JSON.stringify(player.getState().official.error)).not.toMatch(/PRIVATE_NAME|PRIVATE_TOKEN/)
  })

  it('ignores queued errors from the previous resource and intentional cancellation', async () => {
    const player = engine()
    const video = player.element('official')
    const listeners = vi.spyOn(video, 'addEventListener')
    await player.load('official', descriptor('/first.mp4'))
    const previous = listeners.mock.calls.find(([event]) => event === 'error')![1] as EventListener
    await player.load('official', descriptor('/next.mp4'))
    Object.defineProperty(video, 'error', { configurable: true, value: { code: 4 } })
    previous(new Event('error'))
    Object.defineProperty(video, 'currentSrc', { configurable: true, value: new URL('/first.mp4', document.baseURI).href })
    video.dispatchEvent(new Event('error'))
    expect(player.getState().official.error).toBeNull()
    Object.defineProperty(video, 'currentSrc', { configurable: true, value: video.src })
    Object.defineProperty(video, 'error', { configurable: true, value: { code: 1 } })
    video.dispatchEvent(new Event('error'))
    expect(player.getState().official.error).toBeNull()
    Object.defineProperty(video, 'error', { configurable: true, value: { code: 4 } })
    video.dispatchEvent(new Event('error'))
    expect(player.getState().official.status).toBe('error')
  })
})

describe('bounded HLS recovery', () => {
  async function setup() {
    const fixture = moduleFixture()
    hlsLoader.load = async () => fixture.module
    const player = engine()
    await player.load('official', descriptor('/live.m3u8', 'hls'))
    const video = player.element('official')
    primeMediaElement(video, { duration: 600, currentTime: 42 })
    return { player, video, hls: fixture.instances[0]! }
  }

  it.each(['mediaError', 'networkError'])('makes a recovered %s usable without replacing the video or resetting its position', async type => {
    const { player, video, hls } = await setup()
    hls.error(type)
    expect(player.getState().official.status).toBe('error')
    expect(type === 'mediaError' ? hls.recoverMediaError : hls.startLoad).toHaveBeenCalledTimes(1)
    video.dispatchEvent(new Event('playing'))
    expect(player.element('official')).toBe(video)
    expect(video.currentTime).toBe(42)
    expect(player.getState().official).toMatchObject({ status: 'ready', error: null })
    expect(player.snapshot('official')?.ready).toBe(true)
    expect(hls.destroy).not.toHaveBeenCalled()
  })

  it('stops an outage after three recovery attempts, even if each briefly emits playing', async () => {
    const { player, video, hls } = await setup()
    for (let index = 0; index < 4; index++) {
      hls.error()
      video.dispatchEvent(new Event('playing'))
    }
    hls.error()
    expect(hls.recoverMediaError).toHaveBeenCalledTimes(3)
    expect(hls.destroy).toHaveBeenCalledTimes(1)
    expect(player.getState().official).toMatchObject({ status: 'error', error: { hint: expect.stringContaining('重新载入') } })
    expect(player.snapshot('official')?.ready).toBe(false)
  })

  it('resets the consecutive budget only after stable advancing playback', async () => {
    let now = 0
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    const { player, video, hls } = await setup()
    for (let index = 0; index < 3; index++) {
      hls.error()
      video.dispatchEvent(new Event('playing'))
    }
    await video.play()
    let position = 42
    Object.defineProperty(video, 'currentTime', { configurable: true, get: () => position })
    video.dispatchEvent(new Event('timeupdate'))
    now = 30_001; position += 30
    video.dispatchEvent(new Event('timeupdate'))
    hls.error()
    expect(hls.recoverMediaError).toHaveBeenCalledTimes(4)
    expect(hls.destroy).not.toHaveBeenCalled()
    video.dispatchEvent(new Event('playing'))
    expect(player.snapshot('official')?.ready).toBe(true)
  })

  it('stops cleanly when hls.js throws during recovery', async () => {
    const { player, hls } = await setup()
    hls.recoverMediaError.mockImplementation(() => { throw new Error('failed recovery') })
    expect(() => hls.error()).not.toThrow()
    expect(hls.destroy).toHaveBeenCalledTimes(1)
    expect(player.getState().official.status).toBe('error')
    expect(player.getState().official.error?.recovering).toBe(false)
  })

  it('marks in-place recovery and auto-resumes playback after recoverMediaError leaves video paused', async () => {
    const { player, video, hls } = await setup()
    await video.play()
    const play = vi.spyOn(video, 'play')
    // Simulate hls.recoverMediaError detaching/reattaching MSE and leaving the element paused.
    hls.recoverMediaError.mockImplementation(() => { video.pause() })
    hls.error('mediaError')
    expect(player.getState().official.error?.recovering).toBe(true)
    expect(video.paused).toBe(true)
    play.mockClear()
    video.dispatchEvent(new Event('canplay'))
    expect(play).toHaveBeenCalledTimes(1)
    expect(player.getState().official).toMatchObject({ status: 'ready', error: null })
  })

  it('clears the recovering flag if in-place HLS recovery stalls past timeout', async () => {
    vi.useFakeTimers()
    try {
      const { player, hls } = await setup()
      hls.error('mediaError')
      expect(player.getState().official.error?.recovering).toBe(true)
      await vi.advanceTimersByTimeAsync(6_000)
      expect(player.getState().official.status).toBe('error')
      expect(player.getState().official.error?.recovering).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports non-fatal bufferStalledError as buffering stall and clears it once playback recovers', async () => {
    const { player, video, hls } = await setup()
    hls.error('mediaError', false, 'bufferStalledError')
    expect(player.getState().official.status).toBe('ready')
    expect(player.getState().official.error).toMatchObject({
      fatal: false,
      message: '缓冲不足',
      hint: '正在等待新分片或重新取流',
      detail: { type: 'mediaError', details: 'bufferStalledError', fatal: false },
    })
    expect(hls.recoverMediaError).not.toHaveBeenCalled()
    expect(hls.destroy).not.toHaveBeenCalled()
    video.dispatchEvent(new Event('playing'))
    expect(player.getState().official).toMatchObject({ status: 'ready', error: null })

    // Also clears non-fatal errors when timeupdate advances without a fresh playing event.
    await video.play()
    let position = 42
    Object.defineProperty(video, 'currentTime', { configurable: true, get: () => position })
    video.dispatchEvent(new Event('timeupdate'))
    hls.error('mediaError', false, 'bufferFullError')
    expect(player.getState().official.error).toMatchObject({ fatal: false, message: '播放缓冲已满' })
    position = 43
    video.dispatchEvent(new Event('timeupdate'))
    expect(player.getState().official).toMatchObject({ status: 'ready', error: null })
  })

  it('computes compact MSE buffer limits for extra streams and isolates pauseForHidden from rewindWindowExpired', async () => {
    const standard = computeHlsBufferLimits(true, { height: 1080, fps: 60 })
    const compact = computeHlsBufferLimits(true, { height: 1080, fps: 60, compact: true })
    expect(compact.maxBufferSize).toBeLessThan(standard.maxBufferSize)
    expect(compact.backBufferLength).toBeLessThan(standard.backBufferLength)
    expect(compact.maxBufferLength).toBeLessThan(standard.maxBufferLength)

    const fixture = moduleFixture()
    hlsLoader.load = async () => fixture.module
    const video = document.createElement('video')
    const attachment = await attachMedia(video, descriptor('https://example.test/live.m3u8', 'hls'), {}, undefined, { compactBuffer: true })
    const hls = fixture.instances[0]!
    expect(hls.config.maxBufferSize).toBe(24_000_000)

    // pauseForHidden stops loading once; resumeLoad (rewind-expiry only) must not unpause hidden state.
    expect(attachment.pauseForHidden?.()).toBe(true)
    expect(attachment.pauseForHidden?.()).toBe(false)
    expect(hls.stopLoad).toHaveBeenCalledTimes(1)
    attachment.resumeLoad?.()
    expect(hls.startLoad).not.toHaveBeenCalled()

    // resumeFromHidden resumes at live edge (-1) exactly once and suppresses false rewind-expiry
    // when the stale pre-hide playhead temporarily falls behind the new live manifest window.
    const onRewindWindowExpired = vi.fn()
    const video2 = document.createElement('video')
    let curTime = 10
    let readyStateVal = 2
    Object.defineProperties(video2, {
      currentTime: { configurable: true, get: () => curTime, set: v => { curTime = v } },
      readyState: { configurable: true, get: () => readyStateVal },
      HAVE_ENOUGH_DATA: { configurable: true, value: 4 },
      paused: { configurable: true, value: true },
    })
    const att2 = await attachMedia(video2, descriptor('https://example.test/live2.m3u8', 'hls'), { onRewindWindowExpired }, undefined, { compactBuffer: true })
    const hls2 = fixture.instances[1]!
    // Enter live window [0, 30] at t=10, then hide-pause while live window advances to [200, 260].
    hls2.handlers.get('levelLoaded')?.('levelLoaded', { details: { live: true, fragmentStart: 0, edge: 30, fragments: [] } })
    expect(att2.pauseForHidden?.()).toBe(true)
    expect(hls2.stopLoad).toHaveBeenCalledTimes(1)
    expect(att2.resumeFromHidden?.()).toBe(true)
    expect(hls2.startLoad).toHaveBeenCalledWith(-1)
    // Stale playhead t=10 sees new live window [200, 260] -> must NOT trigger stopLoad or rewind expiry!
    hls2.handlers.get('levelLoaded')?.('levelLoaded', { details: { live: true, fragmentStart: 200, edge: 260, fragments: [] } })
    expect(hls2.stopLoad).toHaveBeenCalledTimes(1)
    expect(onRewindWindowExpired).not.toHaveBeenCalled()
    // Edge case in the 0.25..0.5s gap just before windowStart (currentTime=100, windowStart=100.4):
    // must keep resumingFromHidden armed instead of clearing it and calling stopLoad() on the same tick.
    curTime = 100
    hls2.handlers.get('levelLoaded')?.('levelLoaded', { details: { live: true, fragmentStart: 100.4, edge: 120, fragments: [] } })
    expect(hls2.stopLoad).toHaveBeenCalledTimes(1)
    expect(onRewindWindowExpired).not.toHaveBeenCalled()
    // Once playhead lands strictly inside [windowStart, edge] (currentTime >= windowStart), normal rewind expiry guard re-arms.
    curTime = 250
    hls2.handlers.get('levelLoaded')?.('levelLoaded', { details: { live: true, fragmentStart: 200, edge: 260, fragments: [] } })
    curTime = 250
    hls2.handlers.get('levelLoaded')?.('levelLoaded', { details: { live: true, fragmentStart: 280, edge: 340, fragments: [] } })
    expect(onRewindWindowExpired).toHaveBeenCalledTimes(1)
    expect(hls2.stopLoad).toHaveBeenCalledTimes(2)
    att2.destroy()

    // IndependentMedia.resumeFromHidden never calls play() on a newer source generation if load() supersedes it mid-seek.
    const media = new IndependentMedia('stream-a')
    await media.load(descriptor('https://example.test/a.m3u8', 'hls'))
    let resolveSeek!: (res: { ok: boolean; target: number; clamped: boolean; reason: 'cancelled' | null }) => void
    vi.spyOn(media.controls, 'returnToLive').mockImplementationOnce(
      () => new Promise(resolve => { resolveSeek = resolve }),
    )
    const playSpy = vi.spyOn(media.video, 'play').mockResolvedValue(undefined)
    const resumePromise = media.resumeFromHidden()
    await media.load(descriptor('https://example.test/b.m3u8', 'hls'))
    resolveSeek({ ok: false, target: 0, clamped: false, reason: 'cancelled' })
    expect(await resumePromise).toBe(false)
    expect(playSpy).not.toHaveBeenCalled()
    media.dispose()

    expect(attachment.resumeFromHidden?.()).toBe(true)
    expect(attachment.resumeFromHidden?.()).toBe(false)
    expect(hls.startLoad).toHaveBeenCalledWith(-1)

    attachment.destroy()
  })
})
