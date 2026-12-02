import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FrameHashSampler } from './frameHashSampler'
import type { HashRequest, HashResponse } from './frameHashProtocol'
import type { SourceRole } from '../core/types'
import type { AsyncGrabResult } from '../recognition/frameGrabber'

let frameCallbackOfficial: ((media: number) => void) | null = null
let frameCallbackCommentary: ((media: number) => void) | null = null
const grabScaledAsync = vi.hoisted(() => vi.fn<() => Promise<AsyncGrabResult>>())

vi.mock('../recognition/frameGrabber', () => ({
  FULL_FRAME_ROI: { x: 0, y: 0, w: 1, h: 1 },
  FrameGrabber: class {
    busy = false
    grabScaledAsync = grabScaledAsync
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
    expect(result.message).toBe('两路相差约 75 秒（最多支持 60 秒），请确认是同一局或先同步时间')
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
    const result = await sampler.measure({ windowMs: 1000, appliedOffsetSeconds: 0, fresh: false, signal: { aborted: false } })
    expect(result.message).toBe('画面匹配失败，请重新载入后重试')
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
