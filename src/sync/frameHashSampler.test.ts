import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FrameHashSampler } from './frameHashSampler'
import type { HashRequest, HashResponse } from './frameHashProtocol'
import type { SourceRole } from '../core/types'
import type { AsyncGrabResult } from '../recognition/frameGrabber'

let frameCallbackOfficial: ((media: number) => void) | null = null
let frameCallbackCommentary: ((media: number) => void) | null = null
const grabScaledAsync = vi.hoisted(() => vi.fn<(video?: HTMLVideoElement) => Promise<AsyncGrabResult>>())
const grabScaled = vi.hoisted(() => vi.fn<(video?: HTMLVideoElement) => AsyncGrabResult>())

vi.mock('../recognition/frameGrabber', () => ({
  FULL_FRAME_ROI: { x: 0, y: 0, w: 1, h: 1 },
  FrameGrabber: class {
    busy = false
    grabScaledAsync = grabScaledAsync
    grabScaled = grabScaled
    cancel = vi.fn()
    dispose = vi.fn()
  },
  startFrameLoop: (video: HTMLVideoElement, _fps: number, cb: (media: number) => void) => {
    if (video.dataset.role === 'official') frameCallbackOfficial = cb
    else frameCallbackCommentary = cb
    return () => {}
  },
}))

class FakeWorker {
  onmessage: ((event: MessageEvent<HashResponse>) => void) | null = null
  onerror: (() => void) | null = null
  onmessageerror: (() => void) | null = null
  handleWorkerRequest: ((event: MessageEvent<HashRequest>) => void) | null = null
  posted: HashRequest[] = []
  terminated = false
  throwOnPost = false
  autoAck = true
  nextResponse: Omit<Extract<HashResponse, { type: 'result' }>, 'type' | 'id'> = {
    match: { status: 'rejected', reason: 'no-candidates' },
    counts: { official: 30, commentary: 30 },
    historySpan: { official: 10, commentary: 10 },
    coarse: false,
  }
  postMessage(message: HashRequest): void {
    if (this.throwOnPost) throw new Error('postMessage failed')
    this.posted.push(message)
    if (this.handleWorkerRequest) {
      const handle = this.handleWorkerRequest
      queueMicrotask(() => handle(new MessageEvent('message', { data: message })))
    } else if (message.type === 'frame' && this.autoAck) {
      queueMicrotask(() => {
        this.onmessage?.({ data: { type: 'ack', id: message.id, role: message.role, epoch: message.epoch, seq: message.seq } } as MessageEvent<HashResponse>)
      })
    } else if (message.type === 'match') {
      queueMicrotask(() => {
        this.onmessage?.({ data: { type: 'result', id: message.id, ...this.nextResponse } } as MessageEvent<HashResponse>)
      })
    }
  }
  terminate(): void { this.terminated = true }
}

let workerInstance: FakeWorker | null = null
let workerInstances: FakeWorker[] = []

function makeVideo(role: SourceRole, currentTime: number): HTMLVideoElement {
  const video = document.createElement('video')
  video.dataset.role = role
  Object.defineProperties(video, {
    paused: { configurable: true, value: false },
    seeking: { configurable: true, value: false },
    ended: { configurable: true, value: false },
    readyState: { configurable: true, value: 4 },
    playbackRate: { configurable: true, value: 1 },
    videoWidth: { configurable: true, value: 1280 },
    videoHeight: { configurable: true, value: 720 },
    currentTime: { configurable: true, value: currentTime },
  })
  return video
}

describe('FrameHashSampler guidance messages', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    frameCallbackOfficial = null
    frameCallbackCommentary = null
    grabScaledAsync.mockReset().mockResolvedValue({ ok: false, reason: 'no-video-frame' })
    grabScaled.mockReset().mockReturnValue({ ok: false, reason: 'no-video-frame' })
    workerInstances = []
    vi.stubGlobal('Worker', class {
      constructor() {
        workerInstance = new FakeWorker()
        workerInstances.push(workerInstance)
        return workerInstance
      }
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  function mount(solo = false) {
    const videos = { official: makeVideo('official', 120), commentary: makeVideo('commentary', 40) }
    const statuses: string[] = []
    const revision = { sourceGeneration: 1, observationRevision: 0, continuity: '1:0', seekRevision: 0 }
    const sampler = new FrameHashSampler({
      video: role => videos[role],
      revision: () => revision,
      activeRoles: () => solo ? ['official'] : ['official', 'commentary'],
      config: () => ({ regions: { official: { x: 0, y: 0, w: 1, h: 1 }, commentary: { x: 0, y: 0, w: 1, h: 1 } }, masks: [] }),
      onStatus: status => statuses.push(status),
    })
    return { sampler, statuses, videos, revision }
  }

  it('exports single-stream history after two minutes, seeks, ABR changes and a continuous segment boundary', async () => {
    const { sampler, videos, revision } = mount(true)
    const origOnMessage = self.onmessage
    const worker = workerInstance!
    vi.stubGlobal('postMessage', (data: HashResponse) => worker.onmessage?.(new MessageEvent('message', { data })))
    vi.resetModules()
    await import('./frameHash.worker')
    worker.handleWorkerRequest = self.onmessage
    const video = videos.official
    // Decode callbacks can still arrive while Chromium reports only HAVE_CURRENT_DATA.
    Object.defineProperty(video, 'readyState', { configurable: true, value: video.HAVE_CURRENT_DATA })
    grabScaledAsync.mockImplementation(async () => ({
      ok: true,
      frame: { width: 2, height: 2, pixels: new Uint8ClampedArray(16), mediaTime: video.currentTime, wallTime: performance.now() },
    }))
    const present = async (media: number, elapsedMs = 200) => {
      await vi.advanceTimersByTimeAsync(elapsedMs)
      Object.defineProperty(video, 'currentTime', { configurable: true, value: media })
      frameCallbackOfficial!(media)
      await vi.advanceTimersByTimeAsync(0)
    }
    try {
      expect(sampler.isCapturing('official')).toBe(true)
      expect(sampler.isCapturing('commentary')).toBe(false)
      for (let i = 0; i <= 600; i++) {
        if (i % 25 === 0) revision.observationRevision++
        if (i % 200 === 0) revision.continuity = `1:${i / 200}`
        await present(i / 5)
      }
      const before = await sampler.exportPeerWindow('official')
      expect(before.length).toBeGreaterThan(250)
      expect(before.at(-1)!.pts - before[0]!.pts).toBeCloseTo(60, 0)

      revision.observationRevision++
      revision.seekRevision++
      await present(110)
      const afterSeek = await sampler.exportPeerWindow('official')
      expect(afterSeek.map(frame => frame.pts)).toEqual(before.map(frame => frame.pts))
      const callsAfterSeek = grabScaledAsync.mock.calls.length
      await present(110.2)
      expect(grabScaledAsync).toHaveBeenCalledTimes(callsAfterSeek + 1)

      revision.continuity = '1:4'
      await present(110.4)
      expect(await sampler.exportPeerWindow('official')).toHaveLength(before.length)

      revision.continuity = '1:5'
      await present(20)
      expect((await sampler.exportPeerWindow('official')).map(frame => frame.pts)).toEqual([20])

      revision.sourceGeneration++
      // Export before the first replacement frame must also discard the previous source's history.
      expect(await sampler.exportPeerWindow('official')).toEqual([])
      await present(20.2)
      Object.defineProperty(video, 'videoWidth', { configurable: true, value: 1920 })
      expect(await sampler.exportPeerWindow('official')).toEqual([])
    } finally {
      sampler.dispose()
      self.onmessage = origOnMessage
    }
  })

  it('tells the user to keep playing when history span has not yet covered a large multi-ten-second delay', async () => {
    const { sampler, statuses } = mount()
    workerInstance!.nextResponse = {
      match: { status: 'rejected', reason: 'no-candidates' },
      counts: { official: 40, commentary: 40 },
      historySpan: { official: 15, commentary: 15 },
      coarse: false,
    }
    const pending = sampler.measure({ windowMs: 1000, appliedOffsetSeconds: 0, fresh: false, signal: { aborted: false } })
    await vi.advanceTimersByTimeAsync(10_000)
    const result = await pending
    expect(result.message).toBe('暂未对上，若两路差几十秒请多播一会儿再试')
    expect(result.reason).toBe('no-match')
    expect(statuses).toContain('暂未对上，若两路差几十秒请多播一会儿再试')
    sampler.dispose()
  })

  it('guides the user to verify same match/perspective once >= 50s of history has accumulated without a match', async () => {
    const { sampler } = mount()
    workerInstance!.nextResponse = {
      match: { status: 'rejected', reason: 'no-candidates' },
      counts: { official: 120, commentary: 120 },
      historySpan: { official: 62, commentary: 58 },
      coarse: false,
    }
    const pending = sampler.measure({ windowMs: 1000, appliedOffsetSeconds: 0, fresh: false, signal: { aborted: false } })
    await vi.advanceTimersByTimeAsync(10_000)
    const result = await pending
    expect(result.message).toBe('未找到相同画面，请确认两路是同一局同视角比赛（差值不超过 60 秒）')
    expect(result.reason).toBe('no-match')
    sampler.dispose()
  })

  it('reports the measured gap and live-sync hint when two streams are more than 60s apart', async () => {
    const { sampler } = mount()
    const pairs = Array.from({ length: 24 }, (_, i) => ({ a: 100 + i * 0.2, b: 100 + i * 0.2, cost: 0.01 }))
    workerInstance!.nextResponse = {
      match: { status: 'ok', offset: 0, residual: 0.01, span: 4.6, pairs, confidence: 0.95 },
      counts: { official: 120, commentary: 120 },
      historySpan: { official: 60, commentary: 60 },
      coarse: true,
    }
    const pending = sampler.measure({ windowMs: 1000, appliedOffsetSeconds: 0, fresh: false, signal: { aborted: false } })
    await vi.advanceTimersByTimeAsync(450)
    frameCallbackOfficial?.(120)
    frameCallbackCommentary?.(45)
    await vi.advanceTimersByTimeAsync(100)
    const result = await pending
    expect(result.message).toBe('两路相差约 75 秒（最多支持 60 秒），请确认是同一局或先追新')
    expect(result.reason).toBe('offset-out-of-range')
    expect(result.measuredResidualSeconds).toBeCloseTo(75, 2)
    expect(result.measuredOffsetSeconds).toBeCloseTo(75, 2)
    sampler.dispose()
  })

  it('preserves non-lag rejection reasons and resets worker history when revision changed before measure', async () => {
    const videos = { official: makeVideo('official', 120), commentary: makeVideo('commentary', 40) }
    const revisions = {
      official: { sourceGeneration: 1, observationRevision: 0, continuity: '1:0', seekRevision: 0 },
      commentary: { sourceGeneration: 1, observationRevision: 0, continuity: '1:0', seekRevision: 0 },
    }
    const sampler = new FrameHashSampler({
      video: role => videos[role],
      revision: role => revisions[role],
      config: () => ({ regions: { official: { x: 0, y: 0, w: 1, h: 1 }, commentary: { x: 0, y: 0, w: 1, h: 1 } }, masks: [] }),
      onStatus: () => {},
    })
    const posted: HashRequest[] = []
    const originalPost = workerInstance!.postMessage.bind(workerInstance!)
    workerInstance!.postMessage = message => { posted.push(message); originalPost(message) }
    frameCallbackOfficial?.(120)
    frameCallbackCommentary?.(40)
    revisions.commentary.sourceGeneration = 2
    workerInstance!.nextResponse = {
      match: { status: 'rejected', reason: 'static-sequence' },
      counts: { official: 40, commentary: 40 },
      historySpan: { official: 20, commentary: 20 },
      coarse: false,
    }
    const pending = sampler.measure({ windowMs: 1000, appliedOffsetSeconds: 0, fresh: false, signal: { aborted: false } })
    await vi.advanceTimersByTimeAsync(10_000)
    const result = await pending
    expect(result.reason).toBe('static-sequence')
    expect(posted).toContainEqual({ type: 'reset', role: 'commentary' })
    sampler.dispose()
  })

  it('returns interrupted instead of no-match if revision changes while the final worker query is in flight', async () => {
    const videos = { official: makeVideo('official', 120), commentary: makeVideo('commentary', 40) }
    const revisions = {
      official: { sourceGeneration: 1, observationRevision: 0, continuity: '1:0', seekRevision: 0 },
      commentary: { sourceGeneration: 1, observationRevision: 0, continuity: '1:0', seekRevision: 0 },
    }
    const sampler = new FrameHashSampler({
      video: role => videos[role],
      revision: role => revisions[role],
      config: () => ({ regions: { official: { x: 0, y: 0, w: 1, h: 1 }, commentary: { x: 0, y: 0, w: 1, h: 1 } }, masks: [] }),
      onStatus: () => {},
    })
    let heldReply: (() => void) | null = null
    let queryCount = 0
    workerInstance!.postMessage = message => {
      if (message.type !== 'match') return
      queryCount += 1
      const respond = () => workerInstance!.onmessage?.({
        data: {
          type: 'result',
          id: message.id,
          match: { status: 'rejected', reason: 'no-candidates' },
          counts: { official: 40, commentary: 40 },
          historySpan: { official: 20, commentary: 20 },
          coarse: false,
        },
      } as MessageEvent<HashResponse>)
      // Let earlier queries settle normally; hold the final query across the 9000 ms window deadline
      // and reply before the query's own 5000 ms timeout.
      if (queryCount < 18) queueMicrotask(respond)
      else heldReply = respond
    }
    const pending = sampler.measure({ windowMs: 1000, appliedOffsetSeconds: 0, fresh: false, signal: { aborted: false } })
    await vi.advanceTimersByTimeAsync(9000)
    expect(heldReply).not.toBeNull()
    revisions.official.observationRevision = 1
    await vi.advanceTimersByTimeAsync(200)
    heldReply!()
    const result = await pending
    expect(result.reason).toBe('interrupted')
    sampler.dispose()
  })

  it('finds a delayed overlap inside the extended 75 s post-live-sync detection window', async () => {
    const { sampler } = mount()
    const pairs = Array.from({ length: 24 }, (_, i) => ({ a: 100 + i * 0.2, b: 100 + i * 0.2, cost: 0.01 }))
    workerInstance!.nextResponse = {
      match: { status: 'rejected', reason: 'no-candidates' },
      counts: { official: 40, commentary: 40 },
      historySpan: { official: 10, commentary: 10 },
      coarse: false,
    }
    const pending = sampler.measure({ windowMs: 75_000, appliedOffsetSeconds: 0, fresh: false, signal: { aborted: false } })
    // Past the old 9 s window (at 62.45 s), common frames finally overlap at a 60 s natural offset.
    await vi.advanceTimersByTimeAsync(62_450)
    workerInstance!.nextResponse = {
      match: { status: 'ok', offset: 0, residual: 0.01, span: 4.6, pairs, confidence: 0.95 },
      counts: { official: 200, commentary: 200 },
      historySpan: { official: 62, commentary: 62 },
      coarse: true,
    }
    frameCallbackOfficial?.(180)
    frameCallbackCommentary?.(120)
    await vi.advanceTimersByTimeAsync(100)
    const result = await pending
    expect(result.estimate?.totalOffsetSeconds).toBeCloseTo(60, 1)
    sampler.dispose()
  })

  it('rejects malformed remote peer frames without poisoning local dual-stream matching', async () => {
    const { sampler } = mount()
    const badFrames = [
      { pts: 10, fp: { hashes: new Array(12).fill(0), detail: new Float32Array(2304), valid: new Uint8Array(2304) } },
      { pts: 10, fp: { hashes: new Array(12).fill(0), detail: new Float32Array(2304), valid: new Uint8Array(2304) } },
    ]
    const rejectedNonMono = await sampler.matchPeerFrames('official', badFrames)
    expect(rejectedNonMono?.match).toEqual({ status: 'rejected', reason: 'invalid-remote-frames' })

    const nanFrames = [
      { pts: Number.NaN, fp: { hashes: new Array(12).fill(0), detail: new Float32Array(2304), valid: new Uint8Array(2304) } },
    ]
    const rejectedNan = await sampler.matchPeerFrames('official', nanFrames)
    expect(rejectedNan?.match).toEqual({ status: 'rejected', reason: 'invalid-remote-frames' })

    // Local dual-stream matching must remain completely operational after rejecting bad peer frames.
    const pairs = Array.from({ length: 24 }, (_, i) => ({ a: 100 + i * 0.2, b: 100 + i * 0.2, cost: 0.01 }))
    workerInstance!.nextResponse = {
      match: { status: 'ok', offset: 0, residual: 0.01, span: 4.6, pairs, confidence: 0.95 },
      counts: { official: 40, commentary: 40 },
      historySpan: { official: 20, commentary: 20 },
      coarse: false,
    }
    const pending = sampler.measure({ windowMs: 1000, appliedOffsetSeconds: 0, fresh: false, signal: { aborted: false } })
    await vi.advanceTimersByTimeAsync(450)
    frameCallbackOfficial?.(120)
    frameCallbackCommentary?.(120)
    await vi.advanceTimersByTimeAsync(100)
    const localResult = await pending
    expect(localResult.estimate?.status).toBe('ok')
    sampler.dispose()
  })

  it('automatically rebuilds the worker with backoff after a crash and resumes matching', async () => {
    const { sampler } = mount()
    const firstWorker = workerInstance!
    firstWorker.onerror?.()
    expect(firstWorker.terminated).toBe(true)
    expect(workerInstances).toHaveLength(1)

    // Backoff timer spawns a fresh worker at 250 ms.
    await vi.advanceTimersByTimeAsync(250)
    expect(workerInstances).toHaveLength(2)
    const recoveredWorker = workerInstances[1]!
    const pairs = Array.from({ length: 24 }, (_, i) => ({ a: 100 + i * 0.2, b: 100 + i * 0.2, cost: 0.01 }))
    recoveredWorker.nextResponse = {
      match: { status: 'ok', offset: 0, residual: 0.01, span: 4.6, pairs, confidence: 0.96 },
      counts: { official: 60, commentary: 60 },
      historySpan: { official: 12, commentary: 12 },
      coarse: false,
    }
    const pending = sampler.measure({ windowMs: 2000, appliedOffsetSeconds: 0, fresh: false, signal: { aborted: false } })
    await vi.advanceTimersByTimeAsync(450)
    frameCallbackOfficial?.(120)
    frameCallbackCommentary?.(120)
    await vi.advanceTimersByTimeAsync(100)
    const result = await pending
    expect(result.estimate?.status).toBe('ok')
    sampler.dispose()
  })

  it('caps repeated rapid worker crashes without an infinite tight restart loop', async () => {
    const { sampler } = mount()
    for (let attempt = 0; attempt < 6; attempt += 1) {
      workerInstance!.onerror?.()
      await vi.advanceTimersByTimeAsync(10_000)
    }
    // Initial worker + 5 bounded restarts = 6 total workers, then permanently gives up.
    expect(workerInstances).toHaveLength(6)
    expect(sampler.hasFatalError).toBe(true)
    const result = await sampler.measure({ windowMs: 1000, appliedOffsetSeconds: 0, fresh: false, signal: { aborted: false } })
    expect(result.message).toBe('画面匹配失败，请重新载入后重试')

    // Explicit manual recovery revives a fresh worker without requiring a stream reload.
    expect(sampler.recoverWorker()).toBe(true)
    expect(sampler.hasFatalError).toBe(false)
    expect(workerInstances).toHaveLength(7)
    const pairs = Array.from({ length: 24 }, (_, i) => ({ a: 100 + i * 0.2, b: 100 + i * 0.2, cost: 0.01 }))
    workerInstance!.nextResponse = {
      match: { status: 'ok', offset: 0, residual: 0.01, span: 4.6, pairs, confidence: 0.96 },
      counts: { official: 60, commentary: 60 },
      historySpan: { official: 12, commentary: 12 },
      coarse: false,
    }
    const recoveredPending = sampler.measure({ windowMs: 2000, appliedOffsetSeconds: 0, fresh: false, signal: { aborted: false } })
    await vi.advanceTimersByTimeAsync(450)
    frameCallbackOfficial?.(120)
    frameCallbackCommentary?.(120)
    await vi.advanceTimersByTimeAsync(100)
    expect((await recoveredPending).estimate?.status).toBe('ok')
    sampler.dispose()
  })

  it('caps constructor failures after recoverWorker even when the previous worker ran >30s ago', async () => {
    let throwOnConstruct = false
    vi.stubGlobal('Worker', class {
      constructor() {
        if (throwOnConstruct) throw new Error('worker spawn failed')
        workerInstance = new FakeWorker()
        workerInstances.push(workerInstance)
        return workerInstance
      }
    })
    const { sampler } = mount()
    // Let the initial worker stay alive past WORKER_STABILITY_MS (30 s), then crash to fatalError.
    await vi.advanceTimersByTimeAsync(35_000)
    throwOnConstruct = true
    workerInstance!.onerror?.()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(sampler.hasFatalError).toBe(true)

    // Manual recoverWorker() while constructor keeps throwing MUST still cap at MAX_WORKER_RESTARTS
    // rather than resetting restartCount on stale workerStartedAt and looping forever at 250 ms.
    await vi.advanceTimersByTimeAsync(35_000)
    expect(sampler.recoverWorker()).toBe(false)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(sampler.hasFatalError).toBe(true)
    sampler.dispose()
  })

  it('falls back to bounded synchronous grabScaled after sustained async backpressure and clears history on mediaResetRevision', async () => {
    const videos = { official: makeVideo('official', 100), commentary: makeVideo('commentary', 40) }
    const rev = {
      sourceGeneration: 1,
      attachmentGeneration: 1,
      mediaResetRevision: 0,
      observationRevision: 0,
      continuity: '1:0:0',
      seekRevision: 0,
      nativeSeekRevision: 0,
    }
    const sampler = new FrameHashSampler({
      video: role => videos[role],
      revision: () => rev,
      activeRoles: () => ['official'],
      config: () => ({ regions: { official: { x: 0, y: 0, w: 1, h: 1 }, commentary: { x: 0, y: 0, w: 1, h: 1 } }, masks: [] }),
      onStatus: () => {},
    })
    try {
      const worker = workerInstance!
      grabScaledAsync.mockResolvedValue({ ok: false, skipped: true, reason: 'backpressure' })
      grabScaled.mockImplementation(() => ({
        ok: true,
        frame: { width: 2, height: 2, pixels: new Uint8ClampedArray(16), mediaTime: videos.official.currentTime, wallTime: performance.now() },
      }))

      // 3 consecutive async backpressure failures arm the bounded synchronous fallback.
      for (let i = 0; i < 3; i += 1) {
        await vi.advanceTimersByTimeAsync(200)
        Object.defineProperty(videos.official, 'currentTime', { configurable: true, value: 100 + i * 0.2 })
        frameCallbackOfficial!(100 + i * 0.2)
        await vi.advanceTimersByTimeAsync(0)
      }
      expect(worker.posted.filter(m => m.type === 'frame')).toHaveLength(0)

      // 4th frame uses sync grabScaled and posts to worker cleanly.
      await vi.advanceTimersByTimeAsync(200)
      Object.defineProperty(videos.official, 'currentTime', { configurable: true, value: 100.8 })
      frameCallbackOfficial!(100.8)
      await vi.advanceTimersByTimeAsync(0)
      expect(grabScaled).toHaveBeenCalledTimes(1)
      expect(worker.posted.filter(m => m.type === 'frame')).toHaveLength(1)

      // After cooldown expires and async recovers, async capture resumes without calling grabScaled again.
      grabScaledAsync.mockResolvedValue({
        ok: true,
        frame: { width: 2, height: 2, pixels: new Uint8ClampedArray(16), mediaTime: 111.0, wallTime: performance.now() },
      })
      await vi.advanceTimersByTimeAsync(10_200)
      Object.defineProperty(videos.official, 'currentTime', { configurable: true, value: 111.0 })
      frameCallbackOfficial!(111.0)
      await vi.advanceTimersByTimeAsync(0)
      expect(grabScaled).toHaveBeenCalledTimes(1)
      expect(worker.posted.filter(m => m.type === 'frame')).toHaveLength(2)

      // A single transient failure after cooldown expiry must NOT immediately re-enter sync fallback.
      grabScaledAsync.mockResolvedValueOnce({ ok: false, skipped: true, reason: 'backpressure' })
      await vi.advanceTimersByTimeAsync(200)
      Object.defineProperty(videos.official, 'currentTime', { configurable: true, value: 111.2 })
      frameCallbackOfficial!(111.2)
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(200)
      Object.defineProperty(videos.official, 'currentTime', { configurable: true, value: 111.4 })
      frameCallbackOfficial!(111.4)
      await vi.advanceTimersByTimeAsync(0)
      expect(grabScaled).toHaveBeenCalledTimes(1)

      // mediaResetRevision bump (from hls.recoverMediaError) resets full role history immediately.
      rev.mediaResetRevision += 1
      await vi.advanceTimersByTimeAsync(200)
      Object.defineProperty(videos.official, 'currentTime', { configurable: true, value: 111.6 })
      frameCallbackOfficial!(111.6)
      await vi.advanceTimersByTimeAsync(0)
      expect(worker.posted).toContainEqual({ type: 'reset', role: 'official' })
    } finally {
      sampler.dispose()
    }
  })

  it('queries immediately when anchors are fresh and caps active 60fps capture to ~30fps', async () => {
    const { sampler, videos } = mount()
    grabScaledAsync.mockImplementation(async () => ({
      ok: true,
      frame: { width: 2, height: 2, pixels: new Uint8ClampedArray(16), mediaTime: videos.official.currentTime, wallTime: performance.now() },
    }))
    // 1. Prime fresh anchors before measure() -> first non-fresh query fires without waiting 500ms.
    Object.defineProperty(videos.commentary, 'currentTime', { configurable: true, value: 110 })
    frameCallbackOfficial?.(120)
    frameCallbackCommentary?.(110)
    await vi.advanceTimersByTimeAsync(0)
    const pairs = Array.from({ length: 24 }, (_, i) => ({ a: 100 + i * 0.2, b: 100 + i * 0.2, cost: 0.01 }))
    workerInstance!.nextResponse = {
      match: { status: 'ok', offset: 0, residual: 0.01, span: 4.6, pairs, confidence: 0.96 },
      counts: { official: 60, commentary: 60 },
      historySpan: { official: 20, commentary: 20 },
      coarse: false,
    }
    const t0 = performance.now()
    const immediate = await sampler.measure({ windowMs: 2000, appliedOffsetSeconds: 0, fresh: false, signal: { aborted: false } })
    expect(immediate.estimate?.status).toBe('ok')
    expect(immediate.estimate?.residualSeconds).toBeCloseTo(10, 1)
    expect(performance.now() - t0).toBeLessThan(50)

    // 2. While active, 60fps rVFC ticks (16.67ms) are capped cleanly to every other frame (~30fps).
    workerInstance!.nextResponse = {
      match: { status: 'rejected', reason: 'no-candidates' },
      counts: { official: 10, commentary: 10 },
      historySpan: { official: 10, commentary: 10 },
      coarse: false,
    }
    const ac = new AbortController()
    const activeRun = sampler.measure({ windowMs: 2000, appliedOffsetSeconds: 0, fresh: true, signal: ac.signal })
    let officialPts = 120
    let commentaryPts = 110
    const stepBoth = async (ms: number) => {
      await vi.advanceTimersByTimeAsync(ms)
      officialPts += ms / 1000
      commentaryPts += ms / 1000
      Object.defineProperty(videos.official, 'currentTime', { configurable: true, value: officialPts })
      Object.defineProperty(videos.commentary, 'currentTime', { configurable: true, value: commentaryPts })
    }
    grabScaledAsync.mockClear()
    for (let i = 1; i <= 10; i += 1) {
      await stepBoth(1000 / 60)
      frameCallbackOfficial?.(officialPts)
      await vi.advanceTimersByTimeAsync(0)
    }
    // 10 frames at 60fps (~167ms) yield 5 captured frames at ~30fps instead of 10.
    expect(grabScaledAsync).toHaveBeenCalledTimes(5)

    // 3. After sustained no-candidates (>= 20 samples and >= 1.25s elapsed), commentary lifts to
    // full 60fps for a bounded burst to break odd-frame 60fps phase aliasing, followed by official
    // if still unmatched 1.5s later, then commentary returns to ~30fps once its 3s burst expires.
    workerInstance!.nextResponse = {
      match: { status: 'rejected', reason: 'no-candidates' },
      counts: { official: 24, commentary: 24 },
      historySpan: { official: 10, commentary: 10 },
      coarse: false,
    }
    for (let step = 0; step < 5; step += 1) {
      await stepBoth(250)
      frameCallbackOfficial?.(officialPts)
      frameCallbackCommentary?.(commentaryPts)
      await vi.advanceTimersByTimeAsync(0)
    }
    grabScaledAsync.mockClear()
    for (let i = 1; i <= 6; i += 1) {
      await stepBoth(1000 / 60)
      frameCallbackCommentary?.(commentaryPts)
      await vi.advanceTimersByTimeAsync(0)
    }
    expect(grabScaledAsync).toHaveBeenCalledTimes(6)

    // 1.5s later with continued no-candidates, official also enters its bounded full-rate burst.
    for (let step = 0; step < 7; step += 1) {
      await stepBoth(250)
      frameCallbackOfficial?.(officialPts)
      frameCallbackCommentary?.(commentaryPts)
      await vi.advanceTimersByTimeAsync(0)
    }
    grabScaledAsync.mockClear()
    for (let i = 1; i <= 6; i += 1) {
      await stepBoth(1000 / 60)
      frameCallbackOfficial?.(officialPts)
      await vi.advanceTimersByTimeAsync(0)
    }
    expect(grabScaledAsync).toHaveBeenCalledTimes(6)

    // Once commentary's 3s burst expires, commentary returns to the ~30fps active cap.
    for (let step = 0; step < 6; step += 1) {
      await stepBoth(250)
      frameCallbackOfficial?.(officialPts)
      frameCallbackCommentary?.(commentaryPts)
      await vi.advanceTimersByTimeAsync(0)
    }
    grabScaledAsync.mockClear()
    for (let i = 1; i <= 10; i += 1) {
      await stepBoth(1000 / 60)
      frameCallbackCommentary?.(commentaryPts)
      await vi.advanceTimersByTimeAsync(0)
    }
    expect(grabScaledAsync).toHaveBeenCalledTimes(5)
    ac.abort()
    await vi.advanceTimersByTimeAsync(300)
    const activeOutcome = await activeRun
    expect(activeOutcome.reason).toBe('cancelled')
    sampler.dispose()
  })

  it('recovers cleanly when postMessage throws and ignores stale acks from older epochs', async () => {
    grabScaledAsync.mockImplementation(async () => ({
      ok: true,
      frame: { width: 2, height: 2, pixels: new Uint8ClampedArray(16), mediaTime: 120, wallTime: performance.now() },
    }))
    const { sampler, revision } = mount()
    const w1 = workerInstance!
    w1.autoAck = false
    frameCallbackOfficial?.(120)
    await Promise.resolve()
    const firstFrame = w1.posted.find(item => item.type === 'frame')!
    expect(firstFrame.type).toBe('frame')

    // Bump epoch while first frame is still unacked, send a new frame, then deliver stale ack.
    revision.sourceGeneration = 2
    frameCallbackOfficial?.(121)
    await Promise.resolve()
    const secondFrame = w1.posted.filter(item => item.type === 'frame')[1]!
    expect(secondFrame.type === 'frame' && firstFrame.type === 'frame' && secondFrame.seq !== firstFrame.seq).toBe(true)
    // Stale ack from first epoch must not release the second frame's in-flight slot.
    if (firstFrame.type === 'frame') {
      w1.onmessage?.({ data: { type: 'ack', id: firstFrame.id, role: 'official', epoch: firstFrame.epoch, seq: firstFrame.seq } } as MessageEvent<HashResponse>)
    }
    frameCallbackOfficial?.(122)
    await Promise.resolve()
    expect(w1.posted.filter(item => item.type === 'frame')).toHaveLength(2)

    // Matching ack releases the slot, and a postMessage throw triggers recovery instead of deadlocking.
    if (secondFrame.type === 'frame') {
      w1.onmessage?.({ data: { type: 'ack', id: secondFrame.id, role: 'official', epoch: secondFrame.epoch, seq: secondFrame.seq } } as MessageEvent<HashResponse>)
    }
    w1.throwOnPost = true
    frameCallbackOfficial?.(123)
    await Promise.resolve()
    expect(w1.terminated).toBe(true)
    await vi.advanceTimersByTimeAsync(250)
    expect(workerInstances).toHaveLength(2)
    sampler.dispose()
  })

  it('does not permanently lock sampling after a soft worker error message', async () => {
    const { sampler } = mount()
    workerInstance!.onmessage?.({ data: { type: 'error', message: '忽略区域过大，请至少保留四分之一画面' } } as MessageEvent<HashResponse>)
    await vi.advanceTimersByTimeAsync(600)
    const pairs = Array.from({ length: 24 }, (_, i) => ({ a: 100 + i * 0.2, b: 100 + i * 0.2, cost: 0.01 }))
    workerInstance!.nextResponse = {
      match: { status: 'ok', offset: 0, residual: 0.01, span: 4.6, pairs, confidence: 0.96 },
      counts: { official: 60, commentary: 60 },
      historySpan: { official: 12, commentary: 12 },
      coarse: false,
    }
    const pending = sampler.measure({ windowMs: 2000, appliedOffsetSeconds: 0, fresh: false, signal: { aborted: false } })
    await vi.advanceTimersByTimeAsync(450)
    frameCallbackOfficial?.(120)
    frameCallbackCommentary?.(120)
    await vi.advanceTimersByTimeAsync(100)
    const result = await pending
    expect(result.estimate?.status).toBe('ok')
    sampler.dispose()
  })
})

describe('FrameHashSampler split seekRevision/nativeSeekRevision and boundary correlation', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    frameCallbackOfficial = null
    frameCallbackCommentary = null
    grabScaledAsync.mockReset().mockResolvedValue({ ok: false, reason: 'no-video-frame' })
    grabScaled.mockReset().mockReturnValue({ ok: false, reason: 'no-video-frame' })
    workerInstances = []
    vi.stubGlobal('Worker', class {
      constructor() {
        workerInstance = new FakeWorker()
        workerInstances.push(workerInstance)
        return workerInstance
      }
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  async function mountWithRealWorker() {
    const videos = { official: makeVideo('official', 100), commentary: makeVideo('commentary', 40) }
    const rev = {
      sourceGeneration: 1,
      attachmentGeneration: 1,
      observationRevision: 0,
      continuity: '1:0:0',
      seekRevision: 0,
      nativeSeekRevision: 0,
    }
    const sampler = new FrameHashSampler({
      video: role => videos[role],
      revision: () => rev,
      activeRoles: () => ['official'],
      config: () => ({ regions: { official: { x: 0, y: 0, w: 1, h: 1 }, commentary: { x: 0, y: 0, w: 1, h: 1 } }, masks: [] }),
      onStatus: () => {},
    })
    const origOnMessage = self.onmessage
    const worker = workerInstance!
    vi.stubGlobal('postMessage', (data: HashResponse) => worker.onmessage?.(new MessageEvent('message', { data })))
    vi.resetModules()
    await import('./frameHash.worker')
    worker.handleWorkerRequest = self.onmessage
    const video = videos.official
    grabScaledAsync.mockImplementation(async () => ({
      ok: true,
      frame: { width: 2, height: 2, pixels: new Uint8ClampedArray(16), mediaTime: video.currentTime, wallTime: performance.now() },
    }))
    const present = async (media: number, elapsedMs = 200) => {
      await vi.advanceTimersByTimeAsync(elapsedMs)
      Object.defineProperty(video, 'currentTime', { configurable: true, value: media })
      frameCallbackOfficial!(media)
      await vi.advanceTimersByTimeAsync(0)
    }
    const seed = async (start = 100, count = 8) => {
      for (let i = 0; i < count; i += 1) {
        await present(start + i * 0.2)
      }
    }
    const cleanup = () => {
      sampler.dispose()
      self.onmessage = origOnMessage
    }
    return { sampler, video, rev, present, seed, cleanup }
  }

  it('clears long history on discontinuity + native DOM seeking while preserving history on active engine seek across continuity', async () => {
    const h = await mountWithRealWorker()
    try {
      await h.seed(100, 10)
      const before = await h.sampler.exportPeerWindow('official')
      expect(before.length).toBeGreaterThanOrEqual(8)

      // Active engine seek across continuity (seekRevision + nativeSeekRevision + continuity all change):
      // long history MUST be preserved!
      h.rev.seekRevision += 1
      h.rev.nativeSeekRevision += 1
      h.rev.continuity = '1:1:1'
      await h.present(95)
      const afterEngineSeek = await h.sampler.exportPeerWindow('official')
      expect(afterEngineSeek.length).toBeGreaterThanOrEqual(before.length)

      // Discontinuity + external DOM seeking (nativeSeekRevision bumps, seekRevision stays unchanged) + pts jump:
      // long history MUST be cleared!
      h.rev.nativeSeekRevision += 1
      h.rev.continuity = '1:2:2'
      await h.present(15)
      expect((await h.sampler.exportPeerWindow('official')).map(f => f.pts)).toEqual([15])
    } finally {
      h.cleanup()
    }
  })

  it('clears long history on attachmentGeneration remount and reverse CC + pts jump without seeking', async () => {
    const h = await mountWithRealWorker()
    try {
      await h.seed(100, 8)
      expect((await h.sampler.exportPeerWindow('official')).length).toBeGreaterThanOrEqual(7)

      // Attachment remount (same sourceGeneration, bumped attachmentGeneration) clears history immediately.
      h.rev.attachmentGeneration += 1
      expect(await h.sampler.exportPeerWindow('official')).toEqual([])

      // Seed again, then reverse CC (continuityRevision bumps without forward discontinuity or seeking) + pts jump.
      await h.seed(50, 8)
      expect((await h.sampler.exportPeerWindow('official')).length).toBeGreaterThanOrEqual(7)
      h.rev.continuity = '2:1:2'
      await h.present(12)
      expect((await h.sampler.exportPeerWindow('official')).map(f => f.pts)).toEqual([12])
    } finally {
      h.cleanup()
    }
  })

  it('correlates Order A (jump before CC) and Order B (CC before jump) across a 3 s stall within the 5 s window', async () => {
    const h = await mountWithRealWorker()
    try {
      // Order A: external jump first, 3 s stall, then continuity change -> clears history!
      await h.seed(100, 8)
      const beforeA = await h.sampler.exportPeerWindow('official')
      expect(beforeA.length).toBeGreaterThanOrEqual(7)
      await h.present(20, 200)
      await vi.advanceTimersByTimeAsync(3_000)
      h.rev.continuity = '1:1:1'
      await h.present(20.2, 200)
      expect((await h.sampler.exportPeerWindow('official')).map(f => f.pts)).toEqual([20.2])

      // Order B: start from a clean baseline, continuity change first, 3 s stall, then external jump -> clears history!
      h.sampler.resetRole('official')
      await vi.advanceTimersByTimeAsync(0)
      await h.seed(40, 8)
      expect((await h.sampler.exportPeerWindow('official')).length).toBeGreaterThanOrEqual(7)
      h.rev.continuity = '1:2:2'
      await h.present(41.6, 200)
      await vi.advanceTimersByTimeAsync(3_000)
      await h.present(5, 200)
      expect((await h.sampler.exportPeerWindow('official')).map(f => f.pts)).toEqual([5])

      // Order B with simultaneous CC + nativeSeekRevision bump on a continuous frame,
      // followed by a 3 s stall and delayed PTS jump -> must STILL preserve CC anchor and clear history!
      h.sampler.resetRole('official')
      await vi.advanceTimersByTimeAsync(0)
      await h.seed(70, 8)
      expect((await h.sampler.exportPeerWindow('official')).length).toBeGreaterThanOrEqual(7)
      h.rev.continuity = '1:3:3'
      h.rev.nativeSeekRevision += 1
      await h.present(71.6, 200)
      await vi.advanceTimersByTimeAsync(3_000)
      await h.present(15, 200)
      expect((await h.sampler.exportPeerWindow('official')).map(f => f.pts)).toEqual([15])
    } finally {
      h.cleanup()
    }
  })

  it('does not falsely clear long history after seamless CC -> active engine seek -> revision-only native event', async () => {
    const h = await mountWithRealWorker()
    try {
      await h.seed(100, 8)
      const seededLen = (await h.sampler.exportPeerWindow('official')).length
      expect(seededLen).toBeGreaterThanOrEqual(7)

      // 1. Seamless continuity boundary (no pts jump).
      h.rev.continuity = '1:1:1'
      await h.present(101.6, 200)

      // 2. Active engine seek backward 101.6 -> 96 (clears unconfirmed recentContinuityChange).
      h.rev.seekRevision += 1
      h.rev.nativeSeekRevision += 1
      await h.present(96, 200)

      // 3. Revision-only native event with continuous pts (96.2) -> must NOT clear history!
      h.rev.nativeSeekRevision += 1
      await h.present(96.2, 200)
      expect((await h.sampler.exportPeerWindow('official')).length).toBeGreaterThanOrEqual(seededLen)
    } finally {
      h.cleanup()
    }
  })

  it('drops an in-flight async grab and interrupts measure() on same-shortEpoch jump or nativeSeekRevision bump without new frames', async () => {
    const videos = { official: makeVideo('official', 120), commentary: makeVideo('commentary', 40) }
    const revisions = {
      official: { sourceGeneration: 1, attachmentGeneration: 1, observationRevision: 0, continuity: '1:0:0', seekRevision: 0, nativeSeekRevision: 0 },
      commentary: { sourceGeneration: 1, attachmentGeneration: 1, observationRevision: 0, continuity: '1:0:0', seekRevision: 0, nativeSeekRevision: 0 },
    }
    const sampler = new FrameHashSampler({
      video: role => videos[role],
      revision: role => revisions[role],
      config: () => ({ regions: { official: { x: 0, y: 0, w: 1, h: 1 }, commentary: { x: 0, y: 0, w: 1, h: 1 } }, masks: [] }),
      onStatus: () => {},
    })
    try {
      // 1. Hold grabScaledAsync on frame 1; trigger a same-shortEpoch pts jump on frame 2 -> frame 1 must be dropped!
      let releaseGrab!: () => void
      const grabPromise = new Promise<AsyncGrabResult>(resolve => {
        releaseGrab = () => resolve({
          ok: true,
          frame: { width: 2, height: 2, pixels: new Uint8ClampedArray(16), mediaTime: 120, wallTime: performance.now() },
        })
      })
      grabScaledAsync.mockImplementationOnce(() => grabPromise)
      const worker = workerInstance!
      worker.posted.length = 0

      frameCallbackOfficial?.(120)
      // Same shortEpoch, pts jumps backward to 50 before first grab resolves.
      await vi.advanceTimersByTimeAsync(200)
      Object.defineProperty(videos.official, 'currentTime', { configurable: true, value: 50 })
      frameCallbackOfficial?.(50)
      releaseGrab()
      await vi.advanceTimersByTimeAsync(0)
      // The stale in-flight grab at pts=120 must NOT be posted after shortWindowVersion bumped!
      expect(worker.posted.some(msg => msg.type === 'frame' && msg.pts === 120)).toBe(false)

      // 2. nativeSeekRevision bump during measure() with ZERO new frames must return `interrupted`.
      worker.nextResponse = {
        match: { status: 'rejected', reason: 'no-candidates' },
        counts: { official: 40, commentary: 40 },
        historySpan: { official: 20, commentary: 20 },
        coarse: false,
      }
      const pending = sampler.measure({ windowMs: 2000, appliedOffsetSeconds: 0, fresh: false, signal: { aborted: false } })
      await vi.advanceTimersByTimeAsync(300)
      revisions.official.nativeSeekRevision += 1
      await vi.advanceTimersByTimeAsync(300)
      const res = await pending
      expect(res.reason).toBe('interrupted')
    } finally {
      sampler.dispose()
    }
  })
})

describe('FrameHashSampler scene checks & real-worker invariants', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    frameCallbackOfficial = null
    frameCallbackCommentary = null
    grabScaledAsync.mockReset().mockResolvedValue({ ok: false, reason: 'no-video-frame' })
    grabScaled.mockReset().mockReturnValue({ ok: false, reason: 'no-video-frame' })
    workerInstances = []
    vi.stubGlobal('Worker', class {
      constructor() {
        workerInstance = new FakeWorker()
        workerInstances.push(workerInstance)
        return workerInstance
      }
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  function renderPatternRgba(phase: number, different = false, camBox = false): Uint8ClampedArray {
    const w = 128
    const h = 72
    const out = new Uint8ClampedArray(w * h * 4)
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const nx = x / w
        const ny = y / h
        let v: number
        if (camBox && nx >= 0.72 && ny >= 0.68) {
          v = 240 - ((x * 7 + y * 5 + Math.round(phase * 30)) % 90)
        } else if (different) {
          v = 128 + 90 * Math.cos((nx * 9 - ny * 7) * Math.PI + phase * 1.7) * Math.sin((ny * 5 + phase) * Math.PI)
        } else {
          const wave1 = Math.sin((nx * 6 + phase * 0.65) * Math.PI) * 58
          const wave2 = Math.cos((ny * 4.5 - phase * 0.45) * Math.PI) * 46
          const bar = Math.abs(nx - ((phase * 0.13) % 1)) < 0.08 ? 42 : -12
          v = 128 + wave1 + wave2 + bar
        }
        const clamped = Math.max(0, Math.min(255, Math.round(v)))
        const idx = (y * w + x) * 4
        out[idx] = clamped
        out[idx + 1] = clamped
        out[idx + 2] = clamped
        out[idx + 3] = 255
      }
    }
    return out
  }

  it('runs real-worker scene checks across 55s drifted history, dynamic camera masking, peer export wire purity, and strict seq advance', async () => {
    let monoClock = 1_000
    const videos = { official: makeVideo('official', 0), commentary: makeVideo('commentary', 0) }
    const revisions = {
      official: { sourceGeneration: 1, attachmentGeneration: 1, observationRevision: 0, continuity: '1:0:0', seekRevision: 0, nativeSeekRevision: 0, readinessDropRevision: 0 },
      commentary: { sourceGeneration: 1, attachmentGeneration: 1, observationRevision: 0, continuity: '1:0:0', seekRevision: 0, nativeSeekRevision: 0, readinessDropRevision: 0 },
    }
    let cameraCrop: { x: number; y: number; w: number; h: number } | null = { x: 0.72, y: 0.68, w: 0.28, h: 0.32 }
    const sampler = new FrameHashSampler({
      video: role => videos[role],
      revision: role => revisions[role],
      monotonicNow: () => monoClock,
      config: () => ({
        regions: { official: { x: 0, y: 0, w: 1, h: 1 }, commentary: { x: 0, y: 0, w: 1, h: 1 } },
        masks: [],
        commentaryCameraCrop: cameraCrop,
      }),
      onStatus: () => {},
    })
    const origOnMessage = self.onmessage
    const worker = workerInstance!
    vi.stubGlobal('postMessage', (data: HashResponse) => worker.onmessage?.(new MessageEvent('message', { data })))
    vi.resetModules()
    await import('./frameHash.worker')
    worker.handleWorkerRequest = self.onmessage

    let nextPixelsOfficial = renderPatternRgba(0)
    let nextPixelsCommentary = renderPatternRgba(0, false, true)
    grabScaledAsync.mockImplementation(async (video?: HTMLVideoElement) => ({
      ok: true,
      frame: {
        width: 128,
        height: 72,
        pixels: (video?.dataset.role === 'official' ? nextPixelsOfficial : nextPixelsCommentary).slice(),
        mediaTime: video?.currentTime ?? 0,
        wallTime: performance.now(),
      },
    }))

    const feedPair = async (ptsO: number, ptsC: number, phaseO: number, phaseC: number, opts: { differentC?: boolean; elapsedMs?: number } = {}) => {
      const elapsed = opts.elapsedMs ?? 200
      monoClock += elapsed
      await vi.advanceTimersByTimeAsync(elapsed)
      nextPixelsOfficial = renderPatternRgba(phaseO, false, false)
      nextPixelsCommentary = renderPatternRgba(phaseC, Boolean(opts.differentC), true)
      Object.defineProperty(videos.official, 'currentTime', { configurable: true, value: ptsO })
      Object.defineProperty(videos.commentary, 'currentTime', { configurable: true, value: ptsC })
      frameCallbackOfficial!(ptsO)
      frameCallbackCommentary!(ptsC)
      await vi.advanceTimersByTimeAsync(0)
    }

    try {
      // 1. Seed 58 s of aligned frames so worker builds verifiedMapping & full history; frame messages carry static masks only.
      for (let i = 0; i < 290; i++) {
        const t = 10 + i * 0.2
        await feedPair(t, t, t, t)
      }
      const sentFrames = worker.posted.filter(m => m.type === 'frame')
      expect(sentFrames.length).toBeGreaterThan(20)
      expect(sentFrames.every(m => m.type === 'frame' && m.masks.length === 0)).toBe(true)

      // Matched scene check succeeds with commentary webcam masked out!
      const matched = await sampler.checkScene(0, { requireVerifiedMapping: true })
      expect(matched.status).toBe('matched')
      expect(matched.evidenceAt).toBeDefined()

      // Calling checkScene again WITHOUT new frames on both roles MUST return insufficient (strict seq advance).
      const repeated = await sampler.checkScene(0, { requireVerifiedMapping: true })
      expect(repeated.status).toBe('insufficient')

      // 2. Peer export wire format must strictly keep only { hashes, detail, valid } (no mean/luma/seq/capturedAt leakage).
      const exported = await sampler.exportPeerWindow('official')
      expect(exported.length).toBeGreaterThan(100)
      for (const frame of exported.slice(0, 5)) {
        expect(Object.keys(frame).sort()).toEqual(['fp', 'pts'])
        expect(Object.keys(frame.fp).sort()).toEqual(['detail', 'hashes', 'valid'])
      }

      // 3. Now commentary replays content from 55 s earlier -> real worker detects 'drifted' across 75 s history!
      for (let i = 0; i < 12; i++) {
        const t = 68 + i * 0.2
        await feedPair(t, t, t, t - 55)
      }
      const drifted = await sampler.checkScene(0, { requireVerifiedMapping: true })
      expect(drifted.status).toBe('drifted')

      // 4. Now commentary switches to completely different content -> real worker proves coverage and returns 'diverged'!
      for (let i = 0; i < 8; i++) {
        const t = 70.4 + i * 0.2
        await feedPair(t, t, t, t, { differentC: true })
      }
      const diverged = await sampler.checkScene(0, { requireVerifiedMapping: true })
      expect(diverged.status).toBe('diverged')

      // 5. Filtering with minCapturedAt === current monoClock rejects stale live evidence.
      const stale = await sampler.checkScene(0, { minCapturedAt: monoClock })
      expect(stale.status).toBe('insufficient')
      cameraCrop = null
    } finally {
      sampler.dispose()
      self.onmessage = origOnMessage
    }
  })

  it('enforces single in-flight scene slot (never cleared on timeout or generic error) and ignores non-accepted ACKs', async () => {
    let monoClock = 10_000
    const videos = { official: makeVideo('official', 10), commentary: makeVideo('commentary', 10) }
    const rev = { sourceGeneration: 1, attachmentGeneration: 1, observationRevision: 0, continuity: '1:0:0', seekRevision: 0, nativeSeekRevision: 0, readinessDropRevision: 0 }
    const sampler = new FrameHashSampler({
      video: role => videos[role],
      revision: () => rev,
      monotonicNow: () => monoClock,
      config: () => ({ regions: { official: { x: 0, y: 0, w: 1, h: 1 }, commentary: { x: 0, y: 0, w: 1, h: 1 } }, masks: [] }),
      onStatus: () => {},
    })
    grabScaledAsync.mockImplementation(async (video?: HTMLVideoElement) => ({
      ok: true,
      frame: { width: 2, height: 2, pixels: new Uint8ClampedArray(16), mediaTime: video?.currentTime ?? 0, wallTime: performance.now() },
    }))
    const worker = workerInstance!
    worker.autoAck = false
    try {
      // 1. Legacy/non-accepted ACK clears inFlight slot but MUST NOT arm lastAckedFrame.
      frameCallbackOfficial!(10)
      frameCallbackCommentary!(10)
      await vi.advanceTimersByTimeAsync(0)
      for (const msg of worker.posted) {
        if (msg.type === 'frame') {
          worker.onmessage?.({ data: { type: 'ack', id: msg.id, role: msg.role, epoch: msg.epoch, seq: msg.seq, accepted: false } } as MessageEvent<HashResponse>)
        }
      }
      expect((await sampler.checkScene(0)).status).toBe('insufficient')
      expect(worker.posted.filter(m => m.type === 'scene')).toHaveLength(0)

      // 2. Strictly accepted ACKs arm lastAckedFrame and allow a single scene request.
      monoClock += 200
      await vi.advanceTimersByTimeAsync(200)
      Object.defineProperty(videos.official, 'currentTime', { configurable: true, value: 10.2 })
      Object.defineProperty(videos.commentary, 'currentTime', { configurable: true, value: 10.2 })
      frameCallbackOfficial!(10.2)
      frameCallbackCommentary!(10.2)
      await vi.advanceTimersByTimeAsync(0)
      for (const msg of worker.posted.slice(-2)) {
        if (msg.type === 'frame') {
          worker.onmessage?.({ data: { type: 'ack', id: msg.id, role: msg.role, epoch: msg.epoch, seq: msg.seq, accepted: true } } as MessageEvent<HashResponse>)
        }
      }

      // First checkScene posts one 'scene' request; hold reply past timeout AND send generic error -> slot stays locked!
      const p1 = sampler.checkScene(0)
      expect(worker.posted.filter(m => m.type === 'scene')).toHaveLength(1)
      const sceneReq = worker.posted.find(m => m.type === 'scene')!

      // Concurrent checkScene is rejected immediately while slot is busy.
      expect((await sampler.checkScene(0)).status).toBe('insufficient')
      expect(worker.posted.filter(m => m.type === 'scene')).toHaveLength(1)

      // Generic id-less error resolves pending promise null, but MUST NOT unlock sceneRequestInFlightId.
      worker.onmessage?.({ data: { type: 'error', message: 'soft err' } } as MessageEvent<HashResponse>)
      expect((await p1).status).toBe('insufficient')
      expect((await sampler.checkScene(0)).status).toBe('insufficient')
      expect(worker.posted.filter(m => m.type === 'scene')).toHaveLength(1)

      // ID-matched 'scene' reply unlocks the slot cleanly so the next checkScene dispatches.
      if (sceneReq.type === 'scene') {
        worker.onmessage?.({ data: { type: 'scene', id: sceneReq.id, relation: { status: 'insufficient' } } } as MessageEvent<HashResponse>)
      }
      const p2 = sampler.checkScene(0)
      expect(worker.posted.filter(m => m.type === 'scene')).toHaveLength(2)
      const sceneReq2 = worker.posted.filter(m => m.type === 'scene')[1]!
      if (sceneReq2.type === 'scene') {
        worker.onmessage?.({ data: { type: 'scene', id: sceneReq2.id, relation: { status: 'insufficient' } } } as MessageEvent<HashResponse>)
      }
      await p2
    } finally {
      sampler.dispose()
    }
  })

  it('does not commit verifiedMapping when a crop change rejects an in-flight scene check, and isolates mapping by crop config', async () => {
    let monoClock = 1_000
    const videos = { official: makeVideo('official', 0), commentary: makeVideo('commentary', 0) }
    const revisions = {
      official: { sourceGeneration: 1, attachmentGeneration: 1, observationRevision: 0, continuity: '1:0:0', seekRevision: 0, nativeSeekRevision: 0, readinessDropRevision: 0 },
      commentary: { sourceGeneration: 1, attachmentGeneration: 1, observationRevision: 0, continuity: '1:0:0', seekRevision: 0, nativeSeekRevision: 0, readinessDropRevision: 0 },
    }
    let cameraCrop: { x: number; y: number; w: number; h: number } | null = { x: 0.72, y: 0.68, w: 0.28, h: 0.32 }
    const sampler = new FrameHashSampler({
      video: role => videos[role],
      revision: role => revisions[role],
      monotonicNow: () => monoClock,
      config: () => ({
        regions: { official: { x: 0, y: 0, w: 1, h: 1 }, commentary: { x: 0, y: 0, w: 1, h: 1 } },
        masks: [],
        commentaryCameraCrop: cameraCrop,
      }),
      onStatus: () => {},
    })
    const origOnMessage = self.onmessage
    const worker = workerInstance!
    let interceptSceneReply: ((data: HashResponse) => void) | null = null
    vi.stubGlobal('postMessage', (data: HashResponse) => {
      if (data.type === 'scene' && interceptSceneReply) {
        const fn = interceptSceneReply
        interceptSceneReply = null
        fn(data)
        return
      }
      worker.onmessage?.(new MessageEvent('message', { data }))
    })
    vi.resetModules()
    await import('./frameHash.worker')
    worker.handleWorkerRequest = self.onmessage

    let nextPixelsOfficial = renderPatternRgba(0)
    let nextPixelsCommentary = renderPatternRgba(0, false, true)
    grabScaledAsync.mockImplementation(async (video?: HTMLVideoElement) => ({
      ok: true,
      frame: {
        width: 128,
        height: 72,
        pixels: (video?.dataset.role === 'official' ? nextPixelsOfficial : nextPixelsCommentary).slice(),
        mediaTime: video?.currentTime ?? 0,
        wallTime: performance.now(),
      },
    }))

    const feedPair = async (pts: number, opts: { differentC?: boolean } = {}) => {
      monoClock += 200
      await vi.advanceTimersByTimeAsync(200)
      nextPixelsOfficial = renderPatternRgba(pts, false, false)
      nextPixelsCommentary = renderPatternRgba(pts, Boolean(opts.differentC), true)
      Object.defineProperty(videos.official, 'currentTime', { configurable: true, value: pts })
      Object.defineProperty(videos.commentary, 'currentTime', { configurable: true, value: pts })
      frameCallbackOfficial!(pts)
      frameCallbackCommentary!(pts)
      await vi.advanceTimersByTimeAsync(0)
    }

    try {
      for (let i = 0; i < 12; i++) {
        await feedPair(10 + i * 0.2)
      }

      // 1. Trigger a matched scene check under cropA, but mutate crop -> cropB BEFORE delivering its reply!
      const heldReplies: Array<Extract<HashResponse, { type: 'scene' }>> = []
      interceptSceneReply = (data) => {
        if (data.type === 'scene') heldReplies.push(data)
      }
      const rejectedPromise = sampler.checkScene(0, { requireVerifiedMapping: true })
      await Promise.resolve()
      expect(heldReplies).toHaveLength(1)
      const heldReply = heldReplies[0]!
      expect(heldReply.relation.status).toBe('matched')
      expect(heldReply.relation.verifiedMapping).toBeDefined()
      cameraCrop = { x: 0.70, y: 0.66, w: 0.30, h: 0.34 }
      worker.onmessage?.(new MessageEvent('message', { data: heldReply }))
      const rejected = await rejectedPromise
      expect(rejected.status).toBe('insufficient')

      // 2. Immediately feed diverged frames under cropB -> MUST remain 'insufficient' (rejected cropA mapping NOT committed!).
      for (let i = 0; i < 8; i++) {
        await feedPair(12.4 + i * 0.2, { differentC: true })
      }
      const noLeak = await sampler.checkScene(0, { requireVerifiedMapping: true })
      expect(noLeak.status).toBe('insufficient')

      // 3. Now establish a verified matched check under cropB -> commits mapping for cropB ONLY.
      for (let i = 0; i < 10; i++) {
        await feedPair(14.0 + i * 0.2)
      }
      const matchedCropB = await sampler.checkScene(0, { requireVerifiedMapping: true })
      expect(matchedCropB.status).toBe('matched')

      // 4. Diverged under the SAME cropB now proves coverage and succeeds!
      for (let i = 0; i < 8; i++) {
        await feedPair(16.0 + i * 0.2, { differentC: true })
      }
      const divergedCropB = await sampler.checkScene(0, { requireVerifiedMapping: true })
      expect(divergedCropB.status).toBe('diverged')

      // 5. Mutating cropB -> cropC isolates the previously committed cropB mapping -> 'insufficient' until re-verified.
      cameraCrop = { x: 0.68, y: 0.65, w: 0.32, h: 0.35 }
      await feedPair(17.6, { differentC: true })
      const isolatedCropC = await sampler.checkScene(0, { requireVerifiedMapping: true })
      expect(isolatedCropC.status).toBe('insufficient')
    } finally {
      sampler.dispose()
      self.onmessage = origOnMessage
    }
  })

  it('does not treat unmasked measure() match as verified under an active commentary camera crop, and verifies 29.97fps standalone checkScene mapping', async () => {
    let monoClock = 1_000
    const videos = { official: makeVideo('official', 0), commentary: makeVideo('commentary', 0) }
    const revisions = {
      official: { sourceGeneration: 1, attachmentGeneration: 1, observationRevision: 0, continuity: '1:0:0', seekRevision: 0, nativeSeekRevision: 0, readinessDropRevision: 0 },
      commentary: { sourceGeneration: 1, attachmentGeneration: 1, observationRevision: 0, continuity: '1:0:0', seekRevision: 0, nativeSeekRevision: 0, readinessDropRevision: 0 },
    }
    const cameraCrop: { x: number; y: number; w: number; h: number } | null = { x: 0.5, y: 0.5, w: 0.5, h: 0.5 }
    const sampler = new FrameHashSampler({
      video: role => videos[role],
      revision: role => revisions[role],
      monotonicNow: () => monoClock,
      config: () => ({
        regions: { official: { x: 0, y: 0, w: 1, h: 1 }, commentary: { x: 0, y: 0, w: 1, h: 1 } },
        masks: [],
        commentaryCameraCrop: cameraCrop,
      }),
      onStatus: () => {},
    })
    const origOnMessage = self.onmessage
    const worker = workerInstance!
    vi.stubGlobal('postMessage', (data: HashResponse) => worker.onmessage?.(new MessageEvent('message', { data })))
    vi.resetModules()
    await import('./frameHash.worker')
    worker.handleWorkerRequest = self.onmessage

    // Motion lives ONLY inside the bottom-right masked crop (x >= 64, y >= 36); outside the mask both frames are static!
    const renderCropOnlyMotion = (phase: number): Uint8ClampedArray => {
      const out = new Uint8ClampedArray(128 * 72 * 4)
      for (let y = 0; y < 72; y++) {
        for (let x = 0; x < 128; x++) {
          const inCrop = x >= 64 && y >= 36
          const base = inCrop
            ? Math.round(128 + 90 * Math.sin((x + phase * 18) * 0.28) * Math.cos((y + phase * 14) * 0.25))
            : Math.round(120 + 60 * Math.sin(x * 0.14) * Math.cos(y * 0.18))
          const v = Math.max(0, Math.min(255, base))
          const i = (y * 128 + x) * 4
          out[i] = v; out[i + 1] = v; out[i + 2] = v; out[i + 3] = 255
        }
      }
      return out
    }

    let nextO = renderCropOnlyMotion(0)
    let nextC = renderCropOnlyMotion(0)
    grabScaledAsync.mockImplementation(async (video?: HTMLVideoElement) => ({
      ok: true,
      frame: {
        width: 128,
        height: 72,
        pixels: (video?.dataset.role === 'official' ? nextO : nextC).slice(),
        mediaTime: video?.currentTime ?? 0,
        wallTime: performance.now(),
      },
    }))

    const feed = async (pts: number, imgO: Uint8ClampedArray, imgC: Uint8ClampedArray, stepMs = 100) => {
      monoClock += stepMs
      await vi.advanceTimersByTimeAsync(stepMs)
      nextO = imgO
      nextC = imgC
      Object.defineProperty(videos.official, 'currentTime', { configurable: true, value: pts })
      Object.defineProperty(videos.commentary, 'currentTime', { configurable: true, value: pts })
      frameCallbackOfficial!(pts)
      frameCallbackCommentary!(pts)
      await vi.advanceTimersByTimeAsync(0)
    }

    try {
      // 1. Seed 3 s of crop-only shared motion, then keep feeding during measure() so anchors stay fresh (< 350 ms).
      for (let i = 0; i < 30; i++) {
        const pts = 10 + i * 0.1
        const img = renderCropOnlyMotion(pts)
        await feed(pts, img, img, 100)
      }
      const ac = new AbortController()
      const measurePromise = sampler.measure({ windowMs: 2500, appliedOffsetSeconds: 0, fresh: false, signal: ac.signal })
      let settledMeasure = false
      void measurePromise.finally(() => { settledMeasure = true })
      for (let i = 30; i < 65 && !settledMeasure; i++) {
        const pts = 10 + i * 0.1
        const img = renderCropOnlyMotion(pts)
        await feed(pts, img, img, 100)
      }
      const measured = await measurePromise
      expect(measured.estimate?.status).toBe('ok')

      // 2. Now diverge outside the crop -> checkScene MUST NOT inherit unmasked measure()'s mapping under active cameraCrop!
      for (let i = 0; i < 8; i++) {
        const pts = 18.0 + i * 0.2
        await feed(pts, renderPatternRgba(pts, false, false), renderPatternRgba(pts, true, true), 200)
      }
      const unverified = await sampler.checkScene(0, { requireVerifiedMapping: true })
      expect(unverified.status).toBe('insufficient')

      // 3. Standalone 29.97 fps (~66.733 ms cadence) dynamic matched frames under cameraCrop DO establish a verified mapping without measure()!
      const dt29 = 2 / 29.97
      for (let i = 0; i < 18; i++) {
        const pts = 20.0 + i * dt29
        await feed(pts, renderPatternRgba(pts, false, false), renderPatternRgba(pts, false, true), Math.round(dt29 * 1000))
      }
      const matched29 = await sampler.checkScene(0, { requireVerifiedMapping: true })
      expect(matched29.status).toBe('matched')
      expect(matched29.verifiedMapping).toBeDefined()

      for (let i = 0; i < 12; i++) {
        const pts = 21.5 + i * dt29
        await feed(pts, renderPatternRgba(pts, false, false), renderPatternRgba(pts, true, true), Math.round(dt29 * 1000))
      }
      const diverged29 = await sampler.checkScene(0, { requireVerifiedMapping: true })
      expect(diverged29.status).toBe('diverged')
    } finally {
      sampler.dispose()
      self.onmessage = origOnMessage
    }
  })

  it('breaks odd-frame 60fps phase aliasing on fast-panning high-detail frames for both fresh and non-fresh measure()', async () => {
    let monoClock = 10_000
    const videos = { official: makeVideo('official', 10), commentary: makeVideo('commentary', 10) }
    const revisions = {
      official: { sourceGeneration: 1, attachmentGeneration: 1, observationRevision: 0, continuity: '1:0:0', seekRevision: 0, nativeSeekRevision: 0, readinessDropRevision: 0 },
      commentary: { sourceGeneration: 1, attachmentGeneration: 1, observationRevision: 0, continuity: '1:0:0', seekRevision: 0, nativeSeekRevision: 0, readinessDropRevision: 0 },
    }
    const sampler = new FrameHashSampler({
      video: role => videos[role],
      revision: role => revisions[role],
      monotonicNow: () => monoClock,
      config: () => ({
        regions: { official: { x: 0, y: 0, w: 1, h: 1 }, commentary: { x: 0, y: 0, w: 1, h: 1 } },
        masks: [],
      }),
      onStatus: () => {},
    })
    const origOnMessage = self.onmessage
    const worker = workerInstance!
    vi.stubGlobal('postMessage', (data: HashResponse) => worker.onmessage?.(new MessageEvent('message', { data })))
    vi.resetModules()
    await import('./frameHash.worker')
    worker.handleWorkerRequest = self.onmessage

    // High-frequency panning texture where adjacent 60fps frames differ by > 0.20 (well above maxDetail 0.055),
    // so lockstep even/odd 30fps sampling would permanently miss without adaptive full-rate recovery.
    const renderFastPan = (frameIndex: number): Uint8ClampedArray => {
      const out = new Uint8ClampedArray(128 * 72 * 4)
      for (let y = 0; y < 72; y++) {
        for (let x = 0; x < 128; x++) {
          const sx = x + frameIndex * 5
          const sy = y + frameIndex * 3
          const v = Math.max(0, Math.min(255, Math.round(
            128 + 110 * Math.sin(sx * 0.55) * Math.cos(sy * 0.45),
          )))
          const idx = (y * 128 + x) * 4
          out[idx] = v; out[idx + 1] = v; out[idx + 2] = v; out[idx + 3] = 255
        }
      }
      return out
    }

    let nextO = renderFastPan(0)
    let nextC = renderFastPan(1)
    grabScaledAsync.mockImplementation(async (video?: HTMLVideoElement) => ({
      ok: true,
      frame: {
        width: 128,
        height: 72,
        pixels: (video?.dataset.role === 'official' ? nextO : nextC).slice(),
        mediaTime: video?.currentTime ?? 0,
        wallTime: performance.now(),
      },
    }))

    const dtMs = 1000 / 60
    let frameNum = 0
    const stepFrame = async () => {
      frameNum += 1
      monoClock += dtMs
      await vi.advanceTimersByTimeAsync(dtMs)
      const pts = 10 + frameNum / 60
      // Official renders content frame N; commentary renders content frame N+1 (1-frame odd parity shift).
      nextO = renderFastPan(frameNum)
      nextC = renderFastPan(frameNum + 1)
      Object.defineProperty(videos.official, 'currentTime', { configurable: true, value: pts })
      Object.defineProperty(videos.commentary, 'currentTime', { configurable: true, value: pts })
      frameCallbackOfficial!(pts)
      frameCallbackCommentary!(pts)
      await vi.advanceTimersByTimeAsync(0)
    }

    try {
      // 1. Fresh post-seek verification with 1-frame odd parity shift must succeed well within 6s.
      const freshStart = performance.now()
      const freshAc = new AbortController()
      const freshPromise = sampler.measure({ windowMs: 2500, appliedOffsetSeconds: 0, fresh: true, signal: freshAc.signal })
      let freshDone = false
      void freshPromise.finally(() => { freshDone = true })
      for (let i = 0; i < 360 && !freshDone; i++) await stepFrame()
      const freshRes = await freshPromise
      expect(freshRes.estimate?.status, JSON.stringify(freshRes)).toBe('ok')
      expect(Math.abs((freshRes.estimate?.residualSeconds ?? 99) + 1 / 60)).toBeLessThan(0.03)
      expect(performance.now() - freshStart).toBeLessThan(4_500)

      // 2. Non-fresh initial alignment from clean history with 1-frame odd parity shift must succeed well within 9s.
      revisions.official.sourceGeneration += 1
      revisions.commentary.sourceGeneration += 1
      await stepFrame()
      const nonFreshStart = performance.now()
      const nonFreshAc = new AbortController()
      const nonFreshPromise = sampler.measure({ windowMs: 2500, appliedOffsetSeconds: 0, fresh: false, signal: nonFreshAc.signal })
      let nonFreshDone = false
      void nonFreshPromise.finally(() => { nonFreshDone = true })
      for (let i = 0; i < 420 && !nonFreshDone; i++) await stepFrame()
      const nonFreshRes = await nonFreshPromise
      expect(nonFreshRes.estimate?.status, JSON.stringify(nonFreshRes)).toBe('ok')
      expect(Math.abs((nonFreshRes.estimate?.residualSeconds ?? 99) + 1 / 60)).toBeLessThan(0.03)
      expect(performance.now() - nonFreshStart).toBeLessThan(4_500)
    } finally {
      sampler.dispose()
      self.onmessage = origOnMessage
    }
  })

  it('reuses clean settle pre-capture frames and wakes immediately on strict accepted ACKs while deduplicating repeated status updates', async () => {
    let monoClock = 20_000
    const videos = { official: makeVideo('official', 30), commentary: makeVideo('commentary', 30) }
    const revisions = {
      official: { sourceGeneration: 1, attachmentGeneration: 1, observationRevision: 0, continuity: '1:0:0', seekRevision: 0, nativeSeekRevision: 0, readinessDropRevision: 0 },
      commentary: { sourceGeneration: 1, attachmentGeneration: 1, observationRevision: 0, continuity: '1:0:0', seekRevision: 0, nativeSeekRevision: 0, readinessDropRevision: 0 },
    }
    const statusLog: string[] = []
    const sampler = new FrameHashSampler({
      video: role => videos[role],
      revision: role => revisions[role],
      monotonicNow: () => monoClock,
      config: () => ({
        regions: { official: { x: 0, y: 0, w: 1, h: 1 }, commentary: { x: 0, y: 0, w: 1, h: 1 } },
        masks: [],
      }),
      onStatus: msg => { statusLog.push(msg) },
    })
    const origOnMessage = self.onmessage
    const worker = workerInstance!
    vi.stubGlobal('postMessage', (data: HashResponse) => worker.onmessage?.(new MessageEvent('message', { data })))
    vi.resetModules()
    await import('./frameHash.worker')
    worker.handleWorkerRequest = self.onmessage

    let currentImg = renderPatternRgba(30, false, false)
    grabScaledAsync.mockImplementation(async (video?: HTMLVideoElement) => ({
      ok: true,
      frame: {
        width: 128,
        height: 72,
        pixels: currentImg.slice(),
        mediaTime: video?.currentTime ?? 0,
        wallTime: performance.now(),
      },
    }))

    let pts = 30
    const step30 = async () => {
      const dtMs = 1000 / 30
      monoClock += dtMs
      await vi.advanceTimersByTimeAsync(dtMs)
      pts += dtMs / 1000
      currentImg = renderPatternRgba(pts, false, false)
      Object.defineProperty(videos.official, 'currentTime', { configurable: true, value: pts })
      Object.defineProperty(videos.commentary, 'currentTime', { configurable: true, value: pts })
      frameCallbackOfficial!(pts)
      frameCallbackCommentary!(pts)
      await vi.advanceTimersByTimeAsync(0)
    }

    try {
      // Prime observations before settle begins.
      await step30()
      const boundary = sampler.beginFreshPreCapture()
      expect(boundary).not.toBeNull()
      // Collect ~400 ms (12 frames @ 30fps) during clean post-seek settle.
      for (let i = 0; i < 12; i += 1) await step30()

      // Formal fresh verification reuses those ~400 ms of frames and wakes right as 1.25 s span completes (~900 ms).
      const measureStart = performance.now()
      const ac = new AbortController()
      const pending = sampler.measure({
        windowMs: 2500,
        appliedOffsetSeconds: 0,
        fresh: true,
        freshBoundary: boundary,
        signal: ac.signal,
      })
      let settled = false
      void pending.finally(() => { settled = true })
      for (let i = 0; i < 60 && !settled; i += 1) await step30()
      const measured = await pending
      expect(measured.estimate?.status, JSON.stringify(measured)).toBe('ok')
      expect(Math.abs(measured.estimate?.residualSeconds ?? 99)).toBeLessThan(0.05)
      // Reusing ~400 ms from settle + event-driven wakeup completes well below the 1.25 s standalone fresh floor!
      expect(performance.now() - measureStart).toBeLessThan(1_050)

      // Invalidating pre-capture (via seekRevision bump before measure) safely falls back to formal start time.
      const staleBoundary = sampler.beginFreshPreCapture()
      expect(staleBoundary).not.toBeNull()
      for (let i = 0; i < 12; i += 1) await step30()
      revisions.official.seekRevision += 1
      await step30()
      const fallbackStart = performance.now()
      const fallbackPromise = sampler.measure({
        windowMs: 2500,
        appliedOffsetSeconds: 0,
        fresh: true,
        freshBoundary: staleBoundary,
        signal: new AbortController().signal,
      })
      let fallbackDone = false
      void fallbackPromise.finally(() => { fallbackDone = true })
      for (let i = 0; i < 70 && !fallbackDone; i += 1) await step30()
      const fallbackRes = await fallbackPromise
      expect(fallbackRes.estimate?.status).toBe('ok')
      // Because staleBoundary was rejected, it had to collect the full >= 1.25 s fresh window after fallbackStart.
      expect(performance.now() - fallbackStart).toBeGreaterThanOrEqual(1_200)

      // Repeated identical rejection statuses during polling are deduplicated.
      statusLog.length = 0
      worker.handleWorkerRequest = null
      worker.nextResponse = {
        match: { status: 'rejected', reason: 'no-candidates' },
        counts: { official: 10, commentary: 10 },
        historySpan: { official: 10, commentary: 10 },
        coarse: false,
      }
      const dedupAc = new AbortController()
      const dedupRun = sampler.measure({ windowMs: 2000, appliedOffsetSeconds: 0, fresh: false, signal: dedupAc.signal })
      await vi.advanceTimersByTimeAsync(900)
      dedupAc.abort()
      await vi.advanceTimersByTimeAsync(50)
      await dedupRun
      const repeatedRejections = statusLog.filter(msg => msg.includes('暂未对上'))
      expect(repeatedRejections).toHaveLength(1)

      // Non-fatal worker soft error messages must respect the full 500ms cooldown (never bypass via
      // early wakeups, 250ms clamping, or mid-wait soft errors) and resume cleanly after cooldown expires.
      const matchTimes: number[] = []
      const origPost = worker.postMessage.bind(worker)
      worker.postMessage = (msg: HashRequest) => {
        if (msg.type === 'match') matchTimes.push(performance.now())
        origPost(msg)
      }
      const errAc = new AbortController()
      const errRun = sampler.measure({ windowMs: 2000, appliedOffsetSeconds: 0, fresh: false, signal: errAc.signal })
      await vi.advanceTimersByTimeAsync(260)
      let lastErrorAt = 0
      for (let i = 0; i < 4; i += 1) {
        await vi.advanceTimersByTimeAsync(10)
        lastErrorAt = performance.now()
        worker.onmessage?.({ data: { type: 'error', message: '忽略区域过大，请至少保留四分之一画面' } } as MessageEvent<HashResponse>)
      }
      const countAtLastError = matchTimes.length
      // Advance 450ms (< 500ms cooldown): ZERO match queries may be dispatched during cooldown.
      await vi.advanceTimersByTimeAsync(450)
      expect(matchTimes.length).toBe(countAtLastError)
      // Advance another 100ms (past 500ms cooldown): querying resumes cleanly and respects cooldown.
      await vi.advanceTimersByTimeAsync(100)
      expect(matchTimes.length).toBeGreaterThan(countAtLastError)
      expect(matchTimes[countAtLastError]! - lastErrorAt).toBeGreaterThanOrEqual(500)
      errAc.abort()
      await vi.advanceTimersByTimeAsync(50)
      await errRun
      for (let i = 1; i < matchTimes.length; i += 1) {
        expect(matchTimes[i]! - matchTimes[i - 1]!).toBeGreaterThanOrEqual(110)
      }
    } finally {
      sampler.dispose()
      self.onmessage = origOnMessage
    }
  })

  it('forwards sceneSensitivity to the worker, discards stale replies on mid-flight sensitivity change, and preserves verifiedMapping', async () => {
    let monoClock = 10_000
    let sceneSensitivity = 50
    const videos = { official: makeVideo('official', 0), commentary: makeVideo('commentary', 0) }

    const sampler = new FrameHashSampler({
      video: role => videos[role],
      revision: () => ({
        sourceGeneration: 1,
        attachmentGeneration: 1,
        mediaResetRevision: 0,
        observationRevision: 0,
        continuity: '1:0:0',
        seekRevision: 0,
        nativeSeekRevision: 0,
        readinessDropRevision: 0,
      }),
      config: () => ({
        regions: { official: { x: 0, y: 0, w: 1, h: 1 }, commentary: { x: 0, y: 0, w: 1, h: 1 } },
        masks: [],
        sceneSensitivity,
      }),
      monotonicNow: () => monoClock,
      onStatus: () => {},
    })

    const worker = workerInstance!
    const origOnMessage = self.onmessage
    const seenRequests: HashRequest[] = []
    let heldReply: Extract<HashResponse, { type: 'scene' }> | null = null
    let holdNextSceneReply = false
    vi.stubGlobal('postMessage', (data: HashResponse) => {
      if (data.type === 'scene' && holdNextSceneReply) {
        holdNextSceneReply = false
        heldReply = data
        return
      }
      worker.onmessage?.(new MessageEvent('message', { data }))
    })
    vi.resetModules()
    await import('./frameHash.worker')
    const realHandler = self.onmessage
    worker.handleWorkerRequest = (event: MessageEvent<HashRequest>) => {
      seenRequests.push(event.data)
      realHandler?.call(self, event)
    }

    let nextO = renderPatternRgba(0)
    let nextC = renderPatternRgba(0)
    grabScaledAsync.mockImplementation(async (video?: HTMLVideoElement) => ({
      ok: true,
      frame: {
        width: 128,
        height: 72,
        pixels: (video?.dataset.role === 'official' ? nextO : nextC).slice(),
        mediaTime: video?.currentTime ?? 0,
        wallTime: performance.now(),
      },
    }))

    const feed = async (pts: number, differentC = false) => {
      monoClock += 200
      await vi.advanceTimersByTimeAsync(200)
      nextO = renderPatternRgba(pts, false, false)
      nextC = renderPatternRgba(pts, differentC, false)
      Object.defineProperty(videos.official, 'currentTime', { configurable: true, value: pts })
      Object.defineProperty(videos.commentary, 'currentTime', { configurable: true, value: pts })
      frameCallbackOfficial!(pts)
      frameCallbackCommentary!(pts)
      await vi.advanceTimersByTimeAsync(0)
    }

    try {
      for (let i = 0; i < 12; i++) await feed(10 + i * 0.2, false)
      const matched = await sampler.checkScene(0, { requireVerifiedMapping: true })
      expect(matched.status).toBe('matched')
      const firstSceneReq = seenRequests.filter((m): m is Extract<HashRequest, { type: 'scene' }> => m.type === 'scene').at(-1)!
      expect(firstSceneReq.sensitivity).toBeUndefined()

      // Switch sensitivity to 80 and start an in-flight scene check on diverged frames; mutate sensitivity mid-flight -> discarded!
      sceneSensitivity = 80
      for (let i = 0; i < 8; i++) await feed(12.4 + i * 0.2, true)
      holdNextSceneReply = true
      const stalePromise = sampler.checkScene(0, { requireVerifiedMapping: true })
      await Promise.resolve()
      expect(heldReply).not.toBeNull()
      const secondSceneReq = seenRequests.filter((m): m is Extract<HashRequest, { type: 'scene' }> => m.type === 'scene').at(-1)!
      expect(secondSceneReq.sensitivity).toBe(80)

      sceneSensitivity = 25
      worker.onmessage?.(new MessageEvent('message', { data: heldReply! }))
      expect((await stalePromise).status).toBe('insufficient')

      // Next check with fresh frames under sensitivity 25 succeeds immediately using the preserved verifiedMapping!
      await feed(14.2, true)
      const accepted = await sampler.checkScene(0, { requireVerifiedMapping: true })
      expect(accepted.status).toBe('diverged')
      const thirdSceneReq = seenRequests.filter((m): m is Extract<HashRequest, { type: 'scene' }> => m.type === 'scene').at(-1)!
      expect(thirdSceneReq.sensitivity).toBe(25)
    } finally {
      sampler.dispose()
      self.onmessage = origOnMessage
    }
  })

  it('sends configure on spawn, updates worker maxHistorySeconds on dynamic limit change and worker restart, and uses directional limits in rejection messages', async () => {
    const videos = { official: makeVideo('official', 200), commentary: makeVideo('commentary', 100) }
    let maxOffsetSeconds: { official: number; commentary: number } = { official: 180, commentary: 180 }
    const sampler = new FrameHashSampler({
      video: role => videos[role],
      revision: () => ({ sourceGeneration: 1, observationRevision: 0, continuity: '1:0', seekRevision: 0 }),
      config: () => ({
        regions: { official: { x: 0, y: 0, w: 1, h: 1 }, commentary: { x: 0, y: 0, w: 1, h: 1 } },
        masks: [],
        maxOffsetSeconds,
      }),
      onStatus: () => {},
    })

    // 1. Initial spawn posts configure with max(180, 180) + 15 = 195 s.
    const firstWorker = workerInstance!
    expect(firstWorker.posted).toContainEqual({ type: 'configure', maxHistorySeconds: 195 })

    // 2. Measuring a 120 s offset succeeds under 180 s limit (anchor diff 200 - 100 = 100, + appliedOffset 20 = 120).
    const pairs = Array.from({ length: 24 }, (_, i) => ({ a: 100 + i * 0.2, b: 100 + i * 0.2, cost: 0.01 }))
    firstWorker.nextResponse = {
      match: { status: 'ok', offset: 0, residual: 0.01, span: 4.6, pairs, confidence: 0.95 },
      counts: { official: 120, commentary: 120 },
      historySpan: { official: 160, commentary: 160 },
      coarse: true,
    }
    const okPending = sampler.measure({ windowMs: 1000, appliedOffsetSeconds: 20, fresh: false, signal: { aborted: false } })
    await vi.advanceTimersByTimeAsync(450)
    frameCallbackOfficial?.(200)
    frameCallbackCommentary?.(100)
    await vi.advanceTimersByTimeAsync(200)
    const okRun = await okPending
    expect(okRun.estimate?.status).toBe('ok')
    expect(okRun.estimate?.totalOffsetSeconds).toBeCloseTo(120, 1)

    // 3. Asymmetric limit { official: 30, commentary: 180 } rejects +120 s with limitSeconds=30.
    maxOffsetSeconds = { official: 30, commentary: 180 }
    const outPending = sampler.measure({ windowMs: 1000, appliedOffsetSeconds: 20, fresh: false, signal: { aborted: false } })
    await vi.advanceTimersByTimeAsync(450)
    frameCallbackOfficial?.(200)
    frameCallbackCommentary?.(100)
    await vi.advanceTimersByTimeAsync(200)
    const outRun = await outPending
    expect(outRun.reason).toBe('offset-out-of-range')
    expect(outRun.limitSeconds).toBe(30)
    expect(outRun.message).toContain('最多支持 30 秒')

    // 4. Lowering both sides to 60 s triggers a new configure message (75 s) and uses 60 s in no-match guidance.
    maxOffsetSeconds = { official: 60, commentary: 60 }
    firstWorker.nextResponse = {
      match: { status: 'rejected', reason: 'no-candidates' },
      counts: { official: 120, commentary: 120 },
      historySpan: { official: 62, commentary: 62 },
      coarse: false,
    }
    const noMatchPending = sampler.measure({ windowMs: 1000, appliedOffsetSeconds: 0, fresh: false, signal: { aborted: false } })
    await vi.advanceTimersByTimeAsync(10_000)
    const noMatch = await noMatchPending
    expect(firstWorker.posted).toContainEqual({ type: 'configure', maxHistorySeconds: 75 })
    expect(noMatch.message).toContain('差值不超过 60 秒')

    // 5. Worker crash-restart automatically re-applies configure with current maxHistorySeconds.
    maxOffsetSeconds = { official: 120, commentary: 120 }
    firstWorker.onerror?.()
    await vi.advanceTimersByTimeAsync(2000)
    const restartedWorker = workerInstances.at(-1)!
    expect(restartedWorker).not.toBe(firstWorker)
    expect(restartedWorker.posted).toContainEqual({ type: 'configure', maxHistorySeconds: 135 })
    sampler.dispose()
  })

  it('keeps 15fps idle dual capture on 30fps streams with 90kHz PTS rounding instead of dropping to 10fps', async () => {
    const videos = { official: makeVideo('official', 100), commentary: makeVideo('commentary', 100) }
    const sampler = new FrameHashSampler({
      video: role => videos[role],
      revision: () => ({ sourceGeneration: 1, observationRevision: 0, continuity: '1:0', seekRevision: 0 }),
      config: () => ({
        regions: { official: { x: 0, y: 0, w: 1, h: 1 }, commentary: { x: 0, y: 0, w: 1, h: 1 } },
        masks: [],
      }),
      onStatus: () => {},
    })
    grabScaledAsync.mockImplementation(async (video?: HTMLVideoElement) => ({
      ok: true,
      frame: { width: 2, height: 2, pixels: new Uint8ClampedArray(16), mediaTime: video?.currentTime ?? 0, wallTime: performance.now() },
    }))
    grabScaledAsync.mockClear()
    // Simulate 30fps stream with 90kHz PTS rounding where 2-frame delta is 0.066655 s (< 1/15 = 0.066667 s).
    let pts = 100.0
    const step = 0.066655 / 2
    for (let i = 0; i < 30; i += 1) {
      await vi.advanceTimersByTimeAsync(1000 / 30)
      pts += step
      Object.defineProperty(videos.official, 'currentTime', { configurable: true, value: pts })
      frameCallbackOfficial?.(pts)
      await vi.advanceTimersByTimeAsync(0)
    }
    // 30 frames (1 second) at 30fps should capture ~15 frames (every 2nd frame), not 10 frames (every 3rd frame).
    expect(grabScaledAsync).toHaveBeenCalledTimes(15)
    sampler.dispose()
  })

  it('triggers bounded full-rate phase burst on inconsistent-motion while keeping static-sequence excluded', async () => {
    const videos = { official: makeVideo('official', 200), commentary: makeVideo('commentary', 200) }
    const sampler = new FrameHashSampler({
      video: role => videos[role],
      revision: () => ({ sourceGeneration: 1, observationRevision: 0, continuity: '1:0', seekRevision: 0 }),
      config: () => ({
        regions: { official: { x: 0, y: 0, w: 1, h: 1 }, commentary: { x: 0, y: 0, w: 1, h: 1 } },
        masks: [],
      }),
      onStatus: () => {},
    })
    grabScaledAsync.mockImplementation(async (video?: HTMLVideoElement) => ({
      ok: true,
      frame: { width: 2, height: 2, pixels: new Uint8ClampedArray(16), mediaTime: video?.currentTime ?? 0, wallTime: performance.now() },
    }))
    let pts = 200
    const step60 = async () => {
      await vi.advanceTimersByTimeAsync(1000 / 60)
      pts += 1 / 60
      Object.defineProperty(videos.official, 'currentTime', { configurable: true, value: pts })
      Object.defineProperty(videos.commentary, 'currentTime', { configurable: true, value: pts })
      frameCallbackOfficial?.(pts)
      frameCallbackCommentary?.(pts)
      await vi.advanceTimersByTimeAsync(0)
    }
    // 1. static-sequence must NOT trigger full-rate burst (stays capped at ~30fps).
    workerInstance!.nextResponse = {
      match: { status: 'rejected', reason: 'static-sequence' },
      counts: { official: 48, commentary: 48 },
      historySpan: { official: 10, commentary: 10 },
      coarse: false,
    }
    const staticAc = new AbortController()
    const staticRun = sampler.measure({ windowMs: 2500, appliedOffsetSeconds: 0, fresh: false, signal: staticAc.signal })
    for (let i = 0; i < 90; i += 1) await step60()
    grabScaledAsync.mockClear()
    for (let i = 0; i < 6; i += 1) await step60()
    // 6 frames x 2 roles at ~30fps cap -> 6 total grabs (3 per role), NOT 9 (6 commentary + 3 official).
    expect(grabScaledAsync).toHaveBeenCalledTimes(6)
    staticAc.abort()
    await vi.advanceTimersByTimeAsync(300)
    const staticRes = await staticRun
    expect(staticRes.diagnostics?.fullRateBurst).toBeUndefined()

    // 2. inconsistent-motion DOES trigger bounded full-rate burst on commentary.
    workerInstance!.nextResponse = {
      match: { status: 'rejected', reason: 'inconsistent-motion' },
      counts: { official: 48, commentary: 48 },
      historySpan: { official: 10, commentary: 10 },
      coarse: false,
    }
    const incAc = new AbortController()
    const incRun = sampler.measure({ windowMs: 2500, appliedOffsetSeconds: 0, fresh: false, signal: incAc.signal })
    for (let i = 0; i < 20; i += 1) await step60()
    grabScaledAsync.mockClear()
    for (let i = 0; i < 6; i += 1) await step60()
    // Commentary at full 60fps (6 grabs) + official at ~30fps (3 grabs) = 9 grabs!
    expect(grabScaledAsync).toHaveBeenCalledTimes(9)
    incAc.abort()
    await vi.advanceTimersByTimeAsync(300)
    const incRes = await incRun
    expect(incRes.diagnostics?.fullRateBurst).toBe(true)
    sampler.dispose()
  })

  it('retains a clean fresh verification window via freshContinuation across no-match retries, excludes static-sequence, and invalidates on seekRevision', async () => {
    let monoClock = 30_000
    const videos = { official: makeVideo('official', 50), commentary: makeVideo('commentary', 50) }
    const revisions = {
      official: { sourceGeneration: 1, attachmentGeneration: 1, observationRevision: 0, continuity: '1:0:0', seekRevision: 0, nativeSeekRevision: 0, readinessDropRevision: 0 },
      commentary: { sourceGeneration: 1, attachmentGeneration: 1, observationRevision: 0, continuity: '1:0:0', seekRevision: 0, nativeSeekRevision: 0, readinessDropRevision: 0 },
    }
    const sampler = new FrameHashSampler({
      video: role => videos[role],
      revision: role => revisions[role],
      monotonicNow: () => monoClock,
      config: () => ({
        regions: { official: { x: 0, y: 0, w: 1, h: 1 }, commentary: { x: 0, y: 0, w: 1, h: 1 } },
        masks: [],
      }),
      onStatus: () => {},
    })
    const origOnMessage = self.onmessage
    const worker = workerInstance!
    vi.stubGlobal('postMessage', (data: HashResponse) => worker.onmessage?.(new MessageEvent('message', { data })))
    vi.resetModules()
    await import('./frameHash.worker')
    worker.handleWorkerRequest = self.onmessage

    let mode: 'offset-5s' | 'static' | 'aligned' = 'offset-5s'
    let nextO = renderPatternRgba(50, false, false)
    let nextC = renderPatternRgba(45, false, false)
    grabScaledAsync.mockImplementation(async (video?: HTMLVideoElement) => ({
      ok: true,
      frame: {
        width: 128,
        height: 72,
        pixels: (video?.dataset.role === 'official' ? nextO : nextC).slice(),
        mediaTime: video?.currentTime ?? 0,
        wallTime: performance.now(),
      },
    }))

    let pts = 50
    const step20 = async () => {
      const dtMs = 50
      monoClock += dtMs
      await vi.advanceTimersByTimeAsync(dtMs)
      pts += dtMs / 1000
      if (mode === 'static') {
        nextO = renderPatternRgba(50, false, false)
        nextC = renderPatternRgba(50, false, false)
      } else if (mode === 'offset-5s') {
        // 5.0 s residual: a standalone 6.0 s fresh window only sees 1.0 s overlap (< 1.25 s gate!).
        nextO = renderPatternRgba(pts, false, false)
        nextC = renderPatternRgba(pts - 5.0, false, false)
      } else {
        nextO = renderPatternRgba(pts, false, false)
        nextC = renderPatternRgba(pts, false, false)
      }
      Object.defineProperty(videos.official, 'currentTime', { configurable: true, value: pts })
      Object.defineProperty(videos.commentary, 'currentTime', { configurable: true, value: pts })
      frameCallbackOfficial!(pts)
      frameCallbackCommentary!(pts)
      await vi.advanceTimersByTimeAsync(0)
    }

    try {
      await step20()
      // 1. First 6 s fresh verification with 5.0 s residual only collects ~1.0 s overlap (< 1.25 s),
      //    so it times out with no-match and emits freshContinuation.
      const p1 = sampler.measure({ windowMs: 3000, appliedOffsetSeconds: 0, fresh: true, signal: new AbortController().signal })
      let p1Done = false
      void p1.finally(() => { p1Done = true })
      for (let i = 0; i < 150 && !p1Done; i += 1) await step20()
      const res1 = await p1
      expect(res1.estimate).toBeUndefined()
      expect(res1.reason).toBe('no-match')
      expect(res1.freshContinuation).toBeTruthy()

      // 2. Second fresh verification passes freshContinuation: continues accumulating past 1.25 s overlap
      //    and resolves the 5.0 s residual within ~600 ms instead of resetting from 0!
      const p2Start = performance.now()
      const p2 = sampler.measure({
        windowMs: 3000,
        appliedOffsetSeconds: 0,
        fresh: true,
        freshBoundary: res1.freshContinuation,
        signal: new AbortController().signal,
      })
      let p2Done = false
      void p2.finally(() => { p2Done = true })
      for (let i = 0; i < 40 && !p2Done; i += 1) await step20()
      const res2 = await p2
      expect(res2.estimate?.status, JSON.stringify(res2)).toBe('ok')
      expect(res2.estimate?.residualSeconds).toBeCloseTo(5.0, 1)
      expect(res2.diagnostics?.usedFreshContinuation).toBe(true)
      expect(performance.now() - p2Start).toBeLessThan(1_200)

      // 3. static/ambiguous sequences must NOT mint freshContinuation (stale static frames must never poison retries).
      mode = 'static'
      const pStatic = sampler.measure({ windowMs: 3000, appliedOffsetSeconds: 0, fresh: true, signal: new AbortController().signal })
      let pStaticDone = false
      void pStatic.finally(() => { pStaticDone = true })
      for (let i = 0; i < 150 && !pStaticDone; i += 1) await step20()
      const resStatic = await pStatic
      expect(['static-sequence', 'ambiguous-sequence']).toContain(resStatic.reason)
      expect(resStatic.freshContinuation).toBeUndefined()

      // 4. If seekRevision bumps before retrying with a freshContinuation, it must be rejected safely.
      mode = 'offset-5s'
      const p3 = sampler.measure({ windowMs: 3000, appliedOffsetSeconds: 0, fresh: true, signal: new AbortController().signal })
      let p3Done = false
      void p3.finally(() => { p3Done = true })
      for (let i = 0; i < 150 && !p3Done; i += 1) await step20()
      const res3 = await p3
      expect(res3.freshContinuation).toBeTruthy()
      revisions.official.seekRevision += 1
      mode = 'aligned'
      await step20()
      const p4Start = performance.now()
      const p4 = sampler.measure({
        windowMs: 3000,
        appliedOffsetSeconds: 0,
        fresh: true,
        freshBoundary: res3.freshContinuation,
        signal: new AbortController().signal,
      })
      let p4Done = false
      void p4.finally(() => { p4Done = true })
      for (let i = 0; i < 60 && !p4Done; i += 1) await step20()
      const res4 = await p4
      expect(res4.estimate?.status).toBe('ok')
      expect(res4.diagnostics?.usedFreshContinuation).toBeUndefined()
      expect(performance.now() - p4Start).toBeGreaterThanOrEqual(1_200)

      // 5. A transient readinessDropRevision bump during measure() must interrupt cleanly and never mint freshContinuation.
      mode = 'offset-5s'
      const p5 = sampler.measure({ windowMs: 3000, appliedOffsetSeconds: 0, fresh: true, signal: new AbortController().signal })
      let p5Done = false
      void p5.finally(() => { p5Done = true })
      for (let i = 0; i < 40 && !p5Done; i += 1) {
        if (i === 15) revisions.official.readinessDropRevision += 1
        await step20()
      }
      const res5 = await p5
      expect(res5.reason).toBe('interrupted')
      expect(res5.freshContinuation).toBeUndefined()
    } finally {
      sampler.dispose()
      self.onmessage = origOnMessage
    }
  }, 20_000)

  it('invalidateSyncHoldBoundary drops in-flight pre-pause grabs and resets only the short window while preserving coarse history', async () => {
    const videos = { official: makeVideo('official', 120), commentary: makeVideo('commentary', 120) }
    const rev = {
      sourceGeneration: 1,
      attachmentGeneration: 1,
      observationRevision: 0,
      continuity: '1:0:0',
      seekRevision: 0,
      nativeSeekRevision: 0,
      readinessDropRevision: 0,
    }
    const sampler = new FrameHashSampler({
      video: role => videos[role],
      revision: () => rev,
      config: () => ({ regions: { official: { x: 0, y: 0, w: 1, h: 1 }, commentary: { x: 0, y: 0, w: 1, h: 1 } }, masks: [] }),
      onStatus: () => {},
    })
    try {
      let releaseGrab!: () => void
      grabScaledAsync.mockImplementationOnce(() => new Promise<AsyncGrabResult>(resolve => {
        releaseGrab = () => resolve({
          ok: true,
          frame: { width: 2, height: 2, pixels: new Uint8ClampedArray(16), mediaTime: 120, wallTime: performance.now() },
        })
      }))
      const worker = workerInstance!
      worker.posted.length = 0

      // Start an in-flight grab right before pause-hold starts, then invalidate sync hold boundary.
      frameCallbackOfficial?.(120)
      sampler.invalidateSyncHoldBoundary('official')
      releaseGrab()
      await vi.advanceTimersByTimeAsync(0)

      // The worker received a preserveHistory=true short-window reset for official only,
      // and the stale pre-pause grab (pts=120) was dropped!
      expect(worker.posted).toContainEqual({ type: 'reset', role: 'official', preserveHistory: true })
      expect(worker.posted.some(m => m.type === 'frame' && m.role === 'official' && m.pts === 120)).toBe(false)
    } finally {
      sampler.dispose()
    }
  })
})
