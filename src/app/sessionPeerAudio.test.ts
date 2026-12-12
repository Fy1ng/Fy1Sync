import { afterEach, expect, it, vi } from 'vitest'
import type { SourceRole } from '../core/types'
import { MediaEngine } from '../media/mediaEngine'
import { hlsLoader } from '../media/hlsController'
import type { SourceAudioListener } from '../media/sourceAudio'
import { AUDIO_RATE } from '../sync/audioMatch'
import type { PeerAudioJob, PeerAudioResult } from '../sync/peerAudio.worker'
import { primeMediaElement } from '../test/setup'
import { Session } from './session'

const sessions: Session[] = []
afterEach(() => {
  while (sessions.length) sessions.pop()!.dispose()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

/** Inject demuxed HLS samples at the media-engine boundary, keeping the real session and matcher. */
class FixtureEngine extends MediaEngine {
  tap: SourceAudioListener | null = null
  override subscribeSourceAudio(_role: SourceRole, listener: SourceAudioListener): () => void {
    this.tap = listener
    return () => { this.tap = null }
  }
  override sourceAudioStatus(_role: SourceRole): 'ready' { return 'ready' }
}

it('shares a single HLS reference in media time, returning to frame capture and discarding in-flight jobs on source change or exit', async () => {
  const previous = self.onmessage
  await import('../sync/peerAudio.worker')
  const handleAudioJob = self.onmessage!
  self.onmessage = previous
  const work: Array<() => void> = []
  let answer: ((data: PeerAudioResult) => void) | undefined
  vi.stubGlobal('postMessage', (data: PeerAudioResult) => answer?.(data))
  vi.stubGlobal('Worker', class {
    onmessage?: (event: { data: PeerAudioResult }) => void
    constructor(_url: URL, private readonly options: WorkerOptions) {}
    postMessage(job: PeerAudioJob): void {
      if (this.options.name !== 'peer-audio-matching') return
      work.push(() => {
        answer = data => this.onmessage?.({ data })
        try { handleAudioJob.call(self, new MessageEvent('message', { data: job })) }
        finally { answer = undefined }
      })
    }
    terminate() {}
  })
  vi.spyOn(hlsLoader, 'load').mockRejectedValue(new Error('use native test element'))
  vi.spyOn(HTMLMediaElement.prototype, 'canPlayType').mockReturnValue('probably')

  const join = async (role: SourceRole, mediaTime: number) => {
    const engine = new FixtureEngine()
    const session = new Session({ engine, storage: { getItem: () => null, setItem() {} } })
    sessions.push(session)
    const url = 'https://example.test/stream.m3u8'
    await session.loadSource(role, { kind: 'hls', input: url, url, label: '测试直播', loop: false, viaProxy: false })
    const video = engine.element(role)
    primeMediaElement(video, { duration: 600, currentTime: mediaTime })
    Object.defineProperties(video, { videoWidth: { value: 1280 }, videoHeight: { value: 720 } })
    await session.setPlaying(true)
    session.setPeerSyncActive(true)
    expect(engine.tap).toBeNull()
    expect(session.isPeerFingerprintCaptureActive()).toBe(true)
    session.setPeerAudioActive(true)
    expect(engine.tap).toBeTypeOf('function')
    expect(session.isPeerFingerprintCaptureActive()).toBe(false)
    return { session, engine }
  }

  const host = await join('official', 111), guest = await join('commentary', 61)
  let seed = 37
  const common = Float32Array.from({ length: 14 * AUDIO_RATE }, () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed / 2 ** 31 - 1
  })
  const skip = 27_321
  host.engine.tap!({ start: 100, samples: common })
  guest.engine.tap!({ start: 50, samples: common.subarray(skip) })
  host.session.setPeerFollowRate(1.04)
  guest.session.setPeerFollowRate(0.96)
  const sharing = host.session.exportPeerAudioFingerprint(60)
  work.shift()!()
  const fingerprint = await sharing
  expect(fingerprint).toBeTypeOf('string')
  const matching = guest.session.matchPeerAudioFingerprint(fingerprint!)
  work.shift()!()
  const pairs = await matching
  expect(pairs!.length).toBeGreaterThanOrEqual(8)
  for (const p of pairs!) expect(Math.abs((p.b - p.a) - (50 + skip / AUDIO_RATE))).toBeLessThan(0.04)

  const oldSource = guest.session.matchPeerAudioFingerprint(fingerprint!)
  const revision = guest.session.beginSourceChange('commentary')
  work.shift()!()
  expect(await oldSource).toBeNull()
  guest.session.endSourceChange('commentary', revision)

  const oldMethod = host.session.exportPeerAudioFingerprint(60)
  host.session.setPeerAudioActive(false)
  work.shift()!()
  expect(await oldMethod).toBeNull()
  expect(host.engine.tap).toBeNull()
  expect(host.session.isPeerFingerprintCaptureActive()).toBe(true)
  host.session.setPeerAudioActive(true)
  host.engine.tap!({ start: 100, samples: common })
  const oldRoom = host.session.exportPeerAudioFingerprint(60)
  host.session.setPeerSyncActive(false)
  work.shift()!()
  expect(await oldRoom).toBeNull()
  expect(host.engine.tap).toBeNull()
  expect(host.session.isPeerFingerprintCaptureActive()).toBe(false)
})

it('waits briefly for async source audio decoding right after peer audio activation, and aborts cleanly on opt-out', async () => {
  vi.resetModules()
  const previous = self.onmessage
  await import('../sync/peerAudio.worker')
  const handleAudioJob = self.onmessage!
  self.onmessage = previous
  let answer: ((data: PeerAudioResult) => void) | undefined
  vi.stubGlobal('postMessage', (data: PeerAudioResult) => answer?.(data))
  vi.stubGlobal('Worker', class {
    onmessage?: (event: { data: PeerAudioResult }) => void
    postMessage(job: PeerAudioJob): void {
      answer = data => this.onmessage?.({ data })
      try { handleAudioJob.call(self, new MessageEvent('message', { data: job })) }
      finally { answer = undefined }
    }
    terminate() {}
  })
  vi.spyOn(hlsLoader, 'load').mockRejectedValue(new Error('use native test element'))
  vi.spyOn(HTMLMediaElement.prototype, 'canPlayType').mockReturnValue('probably')

  const engine = new FixtureEngine()
  const session = new Session({ engine, storage: { getItem: () => null, setItem() {} } })
  sessions.push(session)
  const url = 'https://example.test/stream.m3u8'
  await session.loadSource('official', { kind: 'hls', input: url, url, label: '测试', loop: false, viaProxy: false })
  primeMediaElement(engine.element('official'), { duration: 600, currentTime: 112 })
  await session.setPlaying(true)
  session.setPeerSyncActive(true)
  session.setPeerAudioActive(true)

  let seed = 91
  const common = Float32Array.from({ length: 12 * AUDIO_RATE }, () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed / 2 ** 31 - 1
  })
  const pendingExport = session.exportPeerAudioFingerprint(60)
  await Promise.resolve()
  engine.tap!({ start: 100, samples: common })
  expect(await pendingExport).toBeTypeOf('string')

  const freshEngine = new FixtureEngine()
  const freshSession = new Session({ engine: freshEngine, storage: { getItem: () => null, setItem() {} } })
  sessions.push(freshSession)
  await freshSession.loadSource('official', { kind: 'hls', input: url, url, label: '测试2', loop: false, viaProxy: false })
  primeMediaElement(freshEngine.element('official'), { duration: 600, currentTime: 112 })
  await freshSession.setPlaying(true)
  freshSession.setPeerSyncActive(true)
  freshSession.setPeerAudioActive(true)
  const cancelledExport = freshSession.exportPeerAudioFingerprint(60)
  freshSession.setPeerAudioActive(false)
  expect(await cancelledExport).toBeNull()
})
