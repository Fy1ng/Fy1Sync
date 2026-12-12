import { afterEach, describe, expect, it, vi } from 'vitest'
import { MediaEngine } from '../media/mediaEngine'
import { primeMediaElement } from '../test/setup'
import type { MediaDescriptor } from '../core/types'
import type { SettingsStorage } from './settings'
import type { BufferState } from '../../electron/bufferManager'
import { apiClient } from './apiClient'
import { FrameGrabber } from '../recognition/frameGrabber'
import type { HashRequest, HashResponse } from '../sync/frameHashProtocol'
import { Session } from './session'

function descriptor(overrides: Partial<MediaDescriptor> = {}): MediaDescriptor {
  return {
    kind: 'progressive',
    url: 'https://example.test/stream.mp4',
    input: 'https://example.test/stream.mp4',
    label: '官方直播',
    loop: false,
    viaProxy: false,
    ...overrides,
  }
}

function memoryStorage(): SettingsStorage {
  const entries = new Map<string, string>()
  return {
    getItem: key => entries.get(key) ?? null,
    setItem: (key, value) => void entries.set(key, value),
  }
}

const sessions: Session[] = []

afterEach(() => {
  while (sessions.length) sessions.pop()!.dispose()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('Session peer-sync primitives', () => {
  it('keeps peerReferenceRole fixed to official when loaded, independent of mainRole swaps, and falls back to commentary when solo', async () => {
    const engine = new MediaEngine()
    const session = new Session({ engine, storage: memoryStorage() })
    sessions.push(session)

    await session.loadSource('commentary', descriptor({ label: '解说直播' }))
    primeMediaElement(engine.element('commentary'), { duration: 600, currentTime: 100, seekableStart: 0, seekableEnd: 600 })
    expect(session.peerReferenceRole()).toBe('commentary')

    await session.loadSource('official', descriptor({ label: '官方直播' }))
    primeMediaElement(engine.element('official'), { duration: 600, currentTime: 120, seekableStart: 0, seekableEnd: 600 })
    expect(session.peerReferenceRole()).toBe('official')

    session.swapRoles()
    expect(session.flush().mainRole).toBe('commentary')
    expect(session.peerReferenceRole()).toBe('official')
  })

  it('resumes local audio capture after source resolution ends and preserves the room reference sampler', async () => {
    const engine = new MediaEngine()
    const session = new Session({ engine, storage: memoryStorage() })
    sessions.push(session)
    for (const role of ['official', 'commentary'] as const) {
      await session.loadSource(role, descriptor())
      const video = engine.element(role)
      Object.defineProperties(video, { videoWidth: { value: 1280 }, videoHeight: { value: 720 } })
      primeMediaElement(video, { duration: 600, currentTime: 120 })
    }
    await session.setPlaying(true)
    const startAudio = vi.fn(() => new Promise<void>(() => {}))
    const closeAudio = vi.fn(async () => {})
    vi.stubGlobal('AudioContext', class {
      audioWorklet = { addModule: startAudio }
      close = closeAudio
    })
    const startWorker = vi.fn()
    vi.stubGlobal('Worker', class {
      constructor(_url: URL, options: WorkerOptions) { startWorker(options.name) }
      postMessage() {}
      terminate() {}
    })

    session.updateSettings({ recognitionMode: 'audio' })
    expect(startAudio).toHaveBeenCalledTimes(1)
    expect(startWorker).not.toHaveBeenCalled()
    session.setPeerSyncActive(true)
    expect(session.isPeerFingerprintCaptureActive()).toBe(true)
    expect(startWorker.mock.calls).toEqual([['frame-matching']])

    const revision = session.beginSourceChange('commentary')
    expect(closeAudio).toHaveBeenCalledTimes(1)
    expect(session.isPeerFingerprintCaptureActive()).toBe(true)
    // A failed resolver can leave the prior streams intact without a media event.
    session.endSourceChange('commentary', revision)
    expect(startAudio).toHaveBeenCalledTimes(2)
    expect(startWorker.mock.calls).toEqual([['frame-matching']])
    session.setPeerSyncActive(false)
    expect(session.isPeerFingerprintCaptureActive()).toBe(false)
    expect(closeAudio).toHaveBeenCalledTimes(1)
  })

  it('keeps solo peer history during reconnect and other-role changes but clears it for a reference change', async () => {
    vi.useFakeTimers()
    const launchWorker = vi.fn()
    let reply: ((response: HashResponse) => void) | undefined
    vi.stubGlobal('postMessage', (message: HashResponse) => reply?.(message))
    const previousHandler = self.onmessage
    await import('../sync/frameHash.worker')
    const handleWorker = self.onmessage!
    self.onmessage = previousHandler
    vi.stubGlobal('Worker', class {
      private readonly matching: boolean
      onmessage: ((message: MessageEvent<HashResponse>) => void) | null = null
      constructor(_url: URL, options: WorkerOptions) {
        this.matching = options.name === 'frame-matching'
        if (this.matching) {
          launchWorker()
          this.postMessage({ type: 'reset' })
        }
      }
      postMessage(data: HashRequest): void {
        if (!this.matching) return
        reply = message => this.onmessage?.(new MessageEvent('message', { data: message }))
        handleWorker.call(self, new MessageEvent('message', { data }))
        reply = undefined
      }
      terminate(): void {}
    })
    vi.spyOn(FrameGrabber.prototype, 'grabScaledAsync').mockImplementation(async (video, _roi, _width, pts) => ({
      ok: true,
      frame: { width: 2, height: 2, pixels: new Uint8ClampedArray(16), mediaTime: pts ?? video.currentTime, wallTime: performance.now() },
    }))
    let bufferEvent!: (state: BufferState) => void
    vi.spyOn(apiClient, 'subscribeBuffer').mockImplementation(listener => {
      bufferEvent = listener
      return () => {}
    })
    const engine = new MediaEngine()
    const session = new Session({ engine, storage: memoryStorage() })
    sessions.push(session)
    await session.loadSource('official', descriptor())
    const element = engine.element('official')
    primeMediaElement(element, { duration: 600, currentTime: 120 })
    Object.defineProperties(element, { videoWidth: { value: 1280 }, videoHeight: { value: 720 } })
    await session.setPlaying(true)
    expect(session.isPeerFingerprintCaptureActive()).toBe(false)
    session.setPeerSyncActive(true)
    expect(session.isPeerFingerprintCaptureActive()).toBe(true)
    for (let i = 0; i < 10; i++) {
      primeMediaElement(element, { duration: 600, currentTime: 120 + i / 5 })
      await vi.advanceTimersByTimeAsync(200)
    }
    const originalWindow = await session.exportPeerFingerprints()
    expect(originalWindow.length).toBeGreaterThanOrEqual(8)
    bufferEvent({ role: 'official', state: 'reconnecting', seconds: 12 })
    bufferEvent({ role: 'commentary', state: 'starting', seconds: 0 })
    const change = session.beginSourceChange('commentary')
    engine.setVolume('official', 0.7)
    await Promise.resolve()
    expect(session.isPeerFingerprintCaptureActive()).toBe(true)
    expect(launchWorker).toHaveBeenCalledOnce()
    expect(await session.exportPeerFingerprints()).toEqual(originalWindow)
    session.endSourceChange('commentary', change)
    await session.setPlaying(false)
    expect(session.isPeerFingerprintCaptureActive()).toBe(false)
    await session.setPlaying(true)
    expect(session.isPeerFingerprintCaptureActive()).toBe(true)
    expect(launchWorker).toHaveBeenCalledOnce()
    expect(await session.exportPeerFingerprints()).toEqual(originalWindow)

    const refChange = session.beginSourceChange('official')
    expect(await session.exportPeerFingerprints()).toEqual([])
    primeMediaElement(element, { duration: 600, currentTime: 5 })
    session.endSourceChange('official', refChange)
    await vi.advanceTimersByTimeAsync(0)
    expect(launchWorker).toHaveBeenCalledTimes(2)
    expect(await session.exportPeerFingerprints()).toEqual([])
  })

  it('preserves mediaTimelineEpoch across shiftPlaybackGroup seeks and returns structured displacement', async () => {
    const engine = new MediaEngine()
    const session = new Session({ engine, storage: memoryStorage() })
    sessions.push(session)

    await session.loadSource('official', descriptor())
    await session.loadSource('commentary', descriptor({ label: '解说直播' }))
    primeMediaElement(engine.element('official'), { duration: 600, currentTime: 100, seekableStart: 0, seekableEnd: 600 })
    primeMediaElement(engine.element('commentary'), { duration: 600, currentTime: 90, seekableStart: 0, seekableEnd: 600 })
    await session.setPlaying(true)

    const before = session.peerPlaybackReading()
    expect(before?.role).toBe('official')
    expect(before?.backMarginSec).toBeCloseTo(90, 2)

    const shifted = await session.shiftPlaybackGroup(-8)
    expect(shifted.ok).toBe(true)
    expect(shifted.requestedDelta).toBe(-8)
    expect(shifted.actualDelta).toBeCloseTo(-8, 2)
    expect(Math.abs(shifted.shortfall)).toBeLessThan(0.05)
    expect(Math.abs(shifted.interStreamDrift)).toBeLessThan(0.05)

    const after = session.peerPlaybackReading()
    // mediaTimelineEpoch must NOT change on a normal seek (excludes observationRevision).
    expect(after?.mediaTimelineEpoch).toBe(before?.mediaTimelineEpoch)
    expect(after?.mediaTime).toBeCloseTo(92, 2)
  })

  it('holds commentary danmaku queued during anti-spoiler peerSyncWait instead of releasing early', async () => {
    vi.useFakeTimers()
    const engine = new MediaEngine()
    let clock = 10_000
    const session = new Session({ engine, storage: memoryStorage(), now: () => clock })
    sessions.push(session)

    await session.loadSource('commentary', descriptor({ label: '解说直播' }))
    const commentaryEl = engine.element('commentary')
    primeMediaElement(commentaryEl, { duration: 600, currentTime: 100, seekableStart: 0, seekableEnd: 120 })
    await session.setPlaying(true)

    // Queue a future danmaku belonging to commentary mediaTime = 105s (5s ahead of current 100s).
    session.timeline.push({
      id: 'spoiler-1',
      text: '翻盘了！',
      user: '观众',
      color: '#ffffff',
      scheduleTime: 105,
      receivedAt: clock,
    })

    // Start a 3-second anti-spoiler peer wait hold.
    const waitPromise = session.beginPeerSyncWait(3)
    await Promise.resolve()
    expect(engine.getState().commentary.paused).toBe(true)

    // Draining danmaku while paused inside peerWaitHold must NOT release the future spoiler.
    expect(session.drainDanmaku()).toEqual([])
    expect(session.timeline.stats().pending).toBe(1)

    // Finish the 3-second wait -> playback resumes.
    clock += 3_100
    await vi.advanceTimersByTimeAsync(3_100)
    const completed = await waitPromise
    expect(completed).toBe(true)
    expect(session.snapshot.peerWait).toBeNull()

    // Still at 100s -> spoiler at 105s stays parked until mediaTime actually reaches 105s.
    expect(session.drainDanmaku()).toEqual([])
    primeMediaElement(commentaryEl, { currentTime: 105.2 })
    const released = session.drainDanmaku()
    expect(released.map(m => m.text)).toEqual(['翻盘了！'])
  })

  it('aligns live forwardMarginSec with host roleLiveTarget so peers can advance to the host live edge', async () => {
    const engine = new MediaEngine()
    const session = new Session({ engine, storage: memoryStorage() })
    sessions.push(session)

    await session.loadSource('official', descriptor({ url: 'app://app/buffer/official/playlist.m3u8' }))
    // Live timebase (duration = Infinity): seekable [0, 120], currentTime = 110 -> local-buffer roleLiveTarget is 115.5 (4.5s margin) -> 5.5s.
    primeMediaElement(engine.element('official'), { duration: Number.POSITIVE_INFINITY, currentTime: 110, seekableStart: 0, seekableEnd: 120 })
    const liveTarget = session.roleLiveTarget('official')!
    expect(liveTarget).toBeCloseTo(115.5, 1)
    const reading = session.peerPlaybackReading()
    expect(reading?.forwardMarginSec).toBeCloseTo(liveTarget - 110, 1)

    // Peer 2s behind host at live edge (113.5 vs 115.5) still has 2.0s forward margin to reach host cleanly.
    primeMediaElement(engine.element('official'), { duration: Number.POSITIVE_INFINITY, currentTime: liveTarget - 2, seekableStart: 0, seekableEnd: 120 })
    const catchingUp = session.peerPlaybackReading()
    expect(catchingUp?.forwardMarginSec).toBeCloseTo(2.0, 1)

    // At or beyond roleLiveTarget (115.6 >= 115.5), forwardMarginSec drops to 0.
    primeMediaElement(engine.element('official'), { duration: Number.POSITIVE_INFINITY, currentTime: liveTarget + 0.1, seekableStart: 0, seekableEnd: 120 })
    const nearEdge = session.peerPlaybackReading()
    expect(nearEdge?.forwardMarginSec).toBe(0)
  })

  it('preserves autoSync authorization on solo shiftPlaybackGroup and reports edge-clamped when seek cannot move', async () => {
    const engine = new MediaEngine()
    const session = new Session({ engine, storage: memoryStorage() })
    sessions.push(session)

    await session.loadSource('official', descriptor())
    primeMediaElement(engine.element('official'), { duration: 600, currentTime: 100, seekableStart: 0, seekableEnd: 600 })
    await session.setPlaying(true)

    session.autoSync.authorize()
    expect(session.autoSync.autoApplyAuthorized).toBe(true)

    const shifted = await session.shiftPlaybackGroup(-5)
    expect(shifted.ok).toBe(true)
    expect(shifted.actualDelta).toBeCloseTo(-5, 1)
    expect(session.autoSync.autoApplyAuthorized).toBe(true)

    // Attempting to rewind past buffer start reports edge-clamped without claiming success.
    primeMediaElement(engine.element('official'), { duration: 600, currentTime: 0, seekableStart: 0, seekableEnd: 600 })
    const clamped = await session.shiftPlaybackGroup(-5)
    expect(clamped.ok).toBe(false)
    expect(clamped.reason).toBe('edge-clamped')
    expect(session.autoSync.autoApplyAuthorized).toBe(true)
  })
})
