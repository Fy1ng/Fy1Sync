import { afterEach, describe, expect, it, vi } from 'vitest'
import { fingerprint, FramePairDistanceCache, matchFrames, WIDTH, HEIGHT, type HashFrame } from './frameHashCore.mjs'
import type { HashRequest, HashResponse } from './frameHashProtocol'

function renderDynamicRgba(phase: number, brightnessShift = 0): Uint8ClampedArray<ArrayBuffer> {
  const out = new Uint8ClampedArray(new ArrayBuffer(WIDTH * HEIGHT * 4))
  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 0; x < WIDTH; x++) {
      const nx = x / WIDTH
      const ny = y / HEIGHT
      const wave1 = Math.sin((nx * 6 + phase * 0.65) * Math.PI) * 58
      const wave2 = Math.cos((ny * 4.5 - phase * 0.45) * Math.PI) * 46
      const bar = Math.abs(nx - ((phase * 0.13) % 1)) < 0.08 ? 42 : -12
      const v = Math.max(0, Math.min(255, Math.round(128 + wave1 + wave2 + bar + brightnessShift)))
      const i = (y * WIDTH + x) * 4
      out[i] = v
      out[i + 1] = v
      out[i + 2] = v
      out[i + 3] = 255
    }
  }
  return out
}

function renderDynamicGray(phase: number, contrastScale = 1): Uint8Array {
  const gray = new Uint8Array(WIDTH * HEIGHT)
  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 0; x < WIDTH; x++) {
      const nx = x / WIDTH
      const ny = y / HEIGHT
      const wave1 = Math.sin((nx * 6 + phase * 0.65) * Math.PI) * 58
      const wave2 = Math.cos((ny * 4.5 - phase * 0.45) * Math.PI) * 46
      const bar = Math.abs(nx - ((phase * 0.13) % 1)) < 0.08 ? 42 : -12
      const v = Math.max(0, Math.min(255, Math.round(128 + (wave1 + wave2 + bar) * contrastScale)))
      gray[y * WIDTH + x] = v
    }
  }
  return gray
}

describe('frameHash.worker peer-match isolation and fallback acceptance', () => {
  afterEach(() => {
    vi.resetModules()
    vi.restoreAllMocks()
  })

  it('returns structured peer-match rejection without emitting global error on malicious remoteFrames', async () => {
    const posted: HashResponse[] = []
    const origPostMessage = globalThis.postMessage
    vi.stubGlobal('postMessage', (msg: HashResponse) => { posted.push(msg) })
    try {
      await import('./frameHash.worker')
      const handler = self.onmessage as ((event: MessageEvent<HashRequest>) => void) | null
      expect(handler).toBeTypeOf('function')

      const badNonMono: HashFrame[] = [
        { pts: 20, fp: { hashes: new Array(12).fill(1), detail: new Float32Array(2304), valid: new Uint8Array(2304) } },
        { pts: 19, fp: { hashes: new Array(12).fill(1), detail: new Float32Array(2304), valid: new Uint8Array(2304) } },
      ]
      handler!({ data: { type: 'match-peer', id: 1, role: 'official', remoteFrames: badNonMono } } as MessageEvent<HashRequest>)

      const badShape = [
        { pts: 1, fp: { hashes: [], detail: new Float32Array(4), valid: new Uint8Array(4) } },
      ] as unknown as HashFrame[]
      handler!({ data: { type: 'match-peer', id: 2, role: 'official', remoteFrames: badShape } } as MessageEvent<HashRequest>)

      // Local match request afterwards must still produce a normal 'result' (worker never poisoned).
      handler!({ data: { type: 'match', id: 3, fresh: false } } as MessageEvent<HashRequest>)

      expect(posted.some(m => m.type === 'error')).toBe(false)
      expect(posted[0]).toEqual({
        type: 'peer-match',
        id: 1,
        match: { status: 'rejected', reason: 'invalid-remote-frames' },
        localSpan: 0,
      })
      expect(posted[1]).toEqual({
        type: 'peer-match',
        id: 2,
        match: { status: 'rejected', reason: 'invalid-remote-frames' },
        localSpan: 0,
      })
      expect(posted[2]?.type).toBe('result')
    } finally {
      vi.stubGlobal('postMessage', origPostMessage)
    }
  })

  it('falls back to 75s coarse history when 12s short buffer hits the ~11s edge-overlap dead zone', async () => {
    const posted: HashResponse[] = []
    const origPostMessage = globalThis.postMessage
    vi.stubGlobal('postMessage', (msg: HashResponse) => { posted.push(msg) })
    try {
      await import('./frameHash.worker')
      const handler = self.onmessage as ((event: MessageEvent<HashRequest>) => void) | null
      expect(handler).toBeTypeOf('function')

      // Feed 24 s of frames at 10 fps with commentary lagging 11.0 s behind official.
      // In the 12 s short buffer, overlap is only ~1.0 s (< 1.25 s / < 20 pairs), so fine matchFrames
      // returns status:'ok' with span ~1.0 s that fails final acceptance; worker MUST fall back to
      // 75 s history where ~13 s overlaps cleanly.
      let id = 1
      const send = (data: HashRequest) => handler!(new MessageEvent('message', { data }))
      for (let i = 0; i <= 240; i += 1) {
        const t = 10 + i * 0.1
        send({
          type: 'frame',
          id: id++,
          role: 'official',
          pts: t,
          wall: t * 1000,
          epoch: '1:0:0',
          width: WIDTH,
          height: HEIGHT,
          pixels: renderDynamicRgba(t),
          masks: [],
        })
        send({
          type: 'frame',
          id: id++,
          role: 'commentary',
          pts: t,
          wall: t * 1000,
          epoch: '1:0:0',
          width: WIDTH,
          height: HEIGHT,
          pixels: renderDynamicRgba(t - 11.0),
          masks: [],
        })
      }

      posted.length = 0
      send({ type: 'match', id: id++, fresh: false })
      const result = posted.find((m): m is Extract<HashResponse, { type: 'result' }> => m.type === 'result')
      expect(result).toBeDefined()
      expect(result!.coarse).toBe(true)
      expect(result!.match.status).toBe('ok')
      expect(result!.match.pairs?.length ?? 0).toBeGreaterThanOrEqual(20)
      expect(result!.match.span ?? 0).toBeGreaterThanOrEqual(1.25)
      expect(result!.match.offset).toBeCloseTo(-11.0, 0)
    } finally {
      vi.stubGlobal('postMessage', origPostMessage)
    }
  })

  it('scores relaxed coarse maxDetail candidates positively and bridges 2-frame history gaps with maxGap', () => {
    const a: HashFrame[] = []
    const b: HashFrame[] = []
    // Add a uniform constant-sign per-pixel perturbation (~17/255 = 0.0667 detail) so EVERY matched
    // pair has cost > 0.065 (old negative-score cliff) while staying strictly inside maxDetail 0.075.
    const perturbedGray = (phase: number): Uint8Array => {
      const base = renderDynamicGray(phase, 1.0)
      const out = new Uint8Array(base.length)
      for (let i = 0; i < base.length; i += 1) {
        const delta = ((i & 1) === 0 ? 17 : -17)
        out[i] = Math.max(0, Math.min(255, base[i]! + delta))
      }
      return out
    }
    for (let i = 0; i < 40; i += 1) {
      const t = 10 + i * 0.2
      // Drop 2 consecutive frames at i=15,16 on stream A (0.6 s gap > old 0.5 s cap, < 0.9 s).
      if (i !== 15 && i !== 16) {
        a.push({ pts: t, fp: fingerprint(renderDynamicGray(t, 1.0)) })
      }
      b.push({ pts: t + 20, fp: fingerprint(perturbedGray(t)) })
    }
    const matched = matchFrames(a, b, {
      stepTolerance: 0.25,
      maxDetail: 0.075,
      minSpan: 1.5,
      temporalStep: 3,
      maxGap: 0.9,
    })
    expect(matched.status).toBe('ok')
    expect(matched.offset).toBeCloseTo(-20, 1)
    expect(matched.pairs?.length ?? 0).toBeGreaterThanOrEqual(30)
  })

  it('surfaces diagnostic coarse history rejections (e.g. ambiguous-sequence) instead of masking with short-buffer no-candidates', async () => {
    const posted: HashResponse[] = []
    const origPostMessage = globalThis.postMessage
    vi.stubGlobal('postMessage', (msg: HashResponse) => { posted.push(msg) })
    try {
      await import('./frameHash.worker')
      const handler = self.onmessage as ((event: MessageEvent<HashRequest>) => void) | null
      expect(handler).toBeTypeOf('function')

      // Feed 25 s where commentary is 18 s behind official (so 12 s buffers have zero overlap -> no-candidates)
      // and both streams display the same static scene -> coarse history detects static-sequence.
      const staticFrame = renderDynamicRgba(5.0)
      const diffFrameA = renderDynamicRgba(100.0)
      const diffFrameB = renderDynamicRgba(200.0)
      let id = 1
      const send = (data: HashRequest) => handler!(new MessageEvent('message', { data }))
      for (let i = 0; i <= 125; i += 1) {
        const t = 10 + i * 0.2
        send({
          type: 'frame',
          id: id++,
          role: 'official',
          pts: t,
          wall: t * 1000,
          epoch: '1:0:0',
          width: WIDTH,
          height: HEIGHT,
          pixels: t < 23 ? staticFrame.slice() : diffFrameA.slice(),
          masks: [],
        })
        send({
          type: 'frame',
          id: id++,
          role: 'commentary',
          pts: t,
          wall: t * 1000,
          epoch: '1:0:0',
          width: WIDTH,
          height: HEIGHT,
          pixels: t >= 28 ? staticFrame.slice() : diffFrameB.slice(),
          masks: [],
        })
      }

      posted.length = 0
      send({ type: 'match', id: id++, fresh: false })
      const result = posted.find((m): m is Extract<HashResponse, { type: 'result' }> => m.type === 'result')
      expect(result).toBeDefined()
      expect(result!.match.status).toBe('rejected')
      expect(result!.match.reason).toBe('ambiguous-sequence')
    } finally {
      vi.stubGlobal('postMessage', origPostMessage)
    }
  })

  it('short-circuits fresh verification queries until minimum pairs and span exist, and matches masked frames accurately', async () => {
    // 1. Masked frames match accurately through packed coarse/detail fast paths.
    const masks = [{ x: 0.75, y: 0.65, width: 0.25, height: 0.35 }]
    const a: HashFrame[] = []
    const b: HashFrame[] = []
    for (let i = 0; i < 30; i += 1) {
      const t = 20 + i * 0.1
      a.push({ pts: t, fp: fingerprint(renderDynamicGray(t, 1.0), masks) })
      b.push({ pts: t + 2.5, fp: fingerprint(renderDynamicGray(t, 1.0), masks) })
    }
    const maskedMatch = matchFrames(a, b, { temporalStep: 3 })
    expect(maskedMatch.status).toBe('ok')
    expect(maskedMatch.offset).toBeCloseTo(-2.5, 2)
    expect(maskedMatch.pairs?.length ?? 0).toBeGreaterThanOrEqual(25)

    // 2. Worker short-circuits fresh verification queries while < 20 frames or < 1.25 s span.
    const posted: HashResponse[] = []
    const origPostMessage = globalThis.postMessage
    vi.stubGlobal('postMessage', (msg: HashResponse) => { posted.push(msg) })
    try {
      await import('./frameHash.worker')
      const handler = self.onmessage as ((event: MessageEvent<HashRequest>) => void) | null
      expect(handler).toBeTypeOf('function')
      const send = (data: HashRequest) => handler!(new MessageEvent('message', { data }))
      let id = 1
      send({ type: 'fresh', since: 5000 })
      for (let i = 0; i < 12; i += 1) {
        const t = 5 + i * 0.08
        for (const role of ['official', 'commentary'] as const) {
          send({
            type: 'frame',
            id: id++,
            role,
            pts: t,
            wall: 5000 + i * 80,
            epoch: '1:0:0',
            width: WIDTH,
            height: HEIGHT,
            pixels: renderDynamicRgba(t),
            masks: [],
          })
        }
      }
      posted.length = 0
      send({ type: 'match', id: id++, fresh: true })
      const shortRes = posted.find((m): m is Extract<HashResponse, { type: 'result' }> => m.type === 'result')
      expect(shortRes?.match).toEqual({ status: 'rejected', reason: 'short-window' })
      expect(shortRes?.coarse).toBe(false)

      // 3. When `a` reaches >= 20 frames and >= 1.25 s span while `b` has slight drift (< 1.25 s),
      // fresh verification must NOT over-reject because `matchFrames` defines span on stream `a`.
      send({ type: 'reset', preserveHistory: false })
      send({ type: 'fresh', since: 9000 })
      for (let i = 0; i < 20; i += 1) {
        const tA = 10 + i * (1.2667 / 19)
        const tB = 10 + i * (1.235 / 19)
        send({
          type: 'frame',
          id: id++,
          role: 'official',
          pts: tA,
          wall: 9000 + i * 67,
          epoch: '2:0:0',
          width: WIDTH,
          height: HEIGHT,
          pixels: renderDynamicRgba(tA),
          masks: [],
        })
        send({
          type: 'frame',
          id: id++,
          role: 'commentary',
          pts: tB,
          wall: 9000 + i * 67,
          epoch: '2:0:0',
          width: WIDTH,
          height: HEIGHT,
          pixels: renderDynamicRgba(tA),
          masks: [],
        })
      }
      posted.length = 0
      send({ type: 'match', id: id++, fresh: true })
      const edgeRes = posted.find((m): m is Extract<HashResponse, { type: 'result' }> => m.type === 'result')
      expect(edgeRes?.match.status).toBe('ok')
      expect(edgeRes?.match.pairs?.length ?? 0).toBeGreaterThanOrEqual(20)
      expect(edgeRes?.match.span ?? 0).toBeGreaterThanOrEqual(1.25)
    } finally {
      vi.stubGlobal('postMessage', origPostMessage)
    }
  })

  it('produces bit-identical results with FramePairDistanceCache across incremental growth, eviction, masks, and role resets', () => {
    const cache = new FramePairDistanceCache(48)
    const masks = [{ x: 0.72, y: 0.68, width: 0.28, height: 0.32 }]
    const a: HashFrame[] = []
    const b: HashFrame[] = []
    for (let i = 1; i <= 60; i += 1) {
      const t = 10 + i * 0.05
      a.push({ frameId: i, pts: t, fp: fingerprint(renderDynamicGray(t, 1.0), masks) })
      b.push({ frameId: i, pts: t + 0.35, fp: fingerprint(renderDynamicGray(t, 1.0), masks) })
      // Maintain rolling 40-frame windows that wrap modulo capacity (48) on i > 48.
      if (a.length > 40) a.shift()
      if (b.length > 40) b.shift()
      if (i === 28 || i === 40 || i === 55 || i === 60) {
        const expected = matchFrames(a, b, { temporalStep: 3 })
        const actual = matchFrames(a, b, { temporalStep: 3, pairCache: cache })
        expect(actual).toEqual(expected)
      }
    }
    // Role reset clears cached rows and still matches stateless baseline after fresh IDs arrive.
    cache.clearRole('official')
    const aAfter = a.map((frame, idx) => ({ ...frame, frameId: 100 + idx }))
    expect(matchFrames(aAfter, b, { temporalStep: 3, pairCache: cache }))
      .toEqual(matchFrames(aAfter, b, { temporalStep: 3 }))
  })
})
