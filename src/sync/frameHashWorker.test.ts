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

  it('matches a 150 s offset across > 900 configured history frames without throwing and reuses coarsePairCache consistently', async () => {
    const tileHash = (step: number, bx: number, by: number): number => {
      let h = (Math.imul(step, 374761393) + Math.imul(bx, 668265263) + Math.imul(by, 2147483647)) | 0
      h = Math.imul(h ^ (h >>> 13), 1274126177)
      return ((h ^ (h >>> 16)) >>> 0) / 4294967295
    }
    const tileGrid = new Uint8Array(48)
    const renderFastRgba = (phase: number): Uint8ClampedArray<ArrayBuffer> => {
      const scaled = phase * 1.25
      const step0 = Math.floor(scaled)
      const frac = scaled - step0
      for (let by = 0; by < 6; by++) {
        for (let bx = 0; bx < 8; bx++) {
          const v0 = tileHash(step0, bx, by)
          const v1 = tileHash(step0 + 1, bx, by)
          tileGrid[by * 8 + bx] = Math.max(0, Math.min(255, Math.round(20 + (v0 + (v1 - v0) * frac) * 215)))
        }
      }
      const out = new Uint8ClampedArray(new ArrayBuffer(WIDTH * HEIGHT * 4))
      for (let y = 0; y < HEIGHT; y++) {
        const rowOff = Math.min(5, (y * 6) >> 6) * 8
        const py = y * WIDTH
        for (let x = 0; x < WIDTH; x++) {
          const v = tileGrid[rowOff + Math.min(7, x >> 4)]!
          const i = (py + x) * 4
          out[i] = v
          out[i + 1] = v
          out[i + 2] = v
          out[i + 3] = 255
        }
      }
      return out
    }
    const posted: HashResponse[] = []
    const origPostMessage = globalThis.postMessage
    vi.stubGlobal('postMessage', (msg: HashResponse) => { posted.push(msg) })
    try {
      await import('./frameHash.worker')
      const handler = self.onmessage as ((event: MessageEvent<HashRequest>) => void) | null
      expect(handler).toBeTypeOf('function')
      const send = (data: HashRequest) => handler!(new MessageEvent('message', { data }))

      let id = 1
      send({ type: 'configure', maxHistorySeconds: 195 })

      // Feed 190 s at 5 fps (951 frames > legacy 900-frame cap) with commentary lagging 150 s behind official.
      for (let i = 0; i <= 950; i += 1) {
        const t = 200 + i * 0.2
        send({
          type: 'frame',
          id: id++,
          role: 'official',
          pts: t,
          wall: t * 1000,
          epoch: '1:0:0',
          width: WIDTH,
          height: HEIGHT,
          pixels: renderFastRgba(t),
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
          pixels: renderFastRgba(t - 150),
          masks: [],
        })
      }

      posted.length = 0
      send({ type: 'match', id: id++, fresh: false })
      expect(posted.some(m => m.type === 'error')).toBe(false)
      const first = posted.find((m): m is Extract<HashResponse, { type: 'result' }> => m.type === 'result')
      expect(first).toBeDefined()
      expect(first!.coarse).toBe(true)
      expect(first!.match.status).toBe('ok')
      expect(first!.match.offset).toBeCloseTo(-150, 0)
      expect(first!.historySpan.official).toBeGreaterThanOrEqual(185)

      // Subsequent re-poll with one extra frame exercises incremental coarsePairCache reuse cleanly.
      const nextT = 200 + 951 * 0.2
      send({
        type: 'frame',
        id: id++,
        role: 'official',
        pts: nextT,
        wall: nextT * 1000,
        epoch: '1:0:0',
        width: WIDTH,
        height: HEIGHT,
        pixels: renderFastRgba(nextT),
        masks: [],
      })
      send({
        type: 'frame',
        id: id++,
        role: 'commentary',
        pts: nextT,
        wall: nextT * 1000,
        epoch: '1:0:0',
        width: WIDTH,
        height: HEIGHT,
        pixels: renderFastRgba(nextT - 150),
        masks: [],
      })
      posted.length = 0
      send({ type: 'match', id: id++, fresh: false })
      const second = posted.find((m): m is Extract<HashResponse, { type: 'result' }> => m.type === 'result')
      expect(second!.match.status).toBe('ok')
      expect(second!.match.offset).toBeCloseTo(-150, 0)

      // Shrinking maxHistorySeconds from 195 s down to 75 s trims stored history cleanly and keeps matching accurate.
      send({ type: 'configure', maxHistorySeconds: 75 })
      posted.length = 0
      send({ type: 'match', id: id++, fresh: false })
      const shrunk = posted.find((m): m is Extract<HashResponse, { type: 'result' }> => m.type === 'result')
      expect(shrunk!.historySpan.official).toBeLessThanOrEqual(76)
      expect(shrunk!.match.status).toBe('rejected')
    } finally {
      vi.stubGlobal('postMessage', origPostMessage)
    }
  }, 15_000)

  it('isolates Peer Sync export/match to 75 s even when local maxHistorySeconds is shorter (45 s) or longer (195 s)', async () => {
    const tileHash = (step: number, bx: number, by: number): number => {
      let h = (Math.imul(step, 374761393) + Math.imul(bx, 668265263) + Math.imul(by, 2147483647)) | 0
      h = Math.imul(h ^ (h >>> 13), 1274126177)
      return ((h ^ (h >>> 16)) >>> 0) / 4294967295
    }
    const renderUniqueGray = (phase: number): Uint8Array => {
      const gray = new Uint8Array(WIDTH * HEIGHT)
      const scaled = phase * 1.25
      const step0 = Math.floor(scaled)
      const frac = scaled - step0
      const cols = 8
      const rows = 6
      for (let y = 0; y < HEIGHT; y++) {
        const by = Math.min(rows - 1, Math.floor((y * rows) / HEIGHT))
        for (let x = 0; x < WIDTH; x++) {
          const bx = Math.min(cols - 1, Math.floor((x * cols) / WIDTH))
          const v0 = tileHash(step0, bx, by)
          const v1 = tileHash(step0 + 1, bx, by)
          const luma = v0 + (v1 - v0) * frac
          gray[y * WIDTH + x] = Math.max(0, Math.min(255, Math.round(20 + luma * 215)))
        }
      }
      return gray
    }
    const renderUniqueRgba = (phase: number): Uint8ClampedArray<ArrayBuffer> => {
      const gray = renderUniqueGray(phase)
      const out = new Uint8ClampedArray(new ArrayBuffer(WIDTH * HEIGHT * 4))
      for (let idx = 0; idx < gray.length; idx++) {
        const v = gray[idx]!
        const i = idx * 4
        out[i] = v
        out[i + 1] = v
        out[i + 2] = v
        out[i + 3] = 255
      }
      return out
    }
    const posted: HashResponse[] = []
    const origPostMessage = globalThis.postMessage
    vi.stubGlobal('postMessage', (msg: HashResponse) => { posted.push(msg) })
    try {
      await import('./frameHash.worker')
      const handler = self.onmessage as ((event: MessageEvent<HashRequest>) => void) | null
      expect(handler).toBeTypeOf('function')
      const send = (data: HashRequest) => handler!(new MessageEvent('message', { data }))

      let id = 1
      // 1. Short local history (45 s): Peer Sync still keeps 75 s window while local coarse match slices to 45 s.
      send({ type: 'configure', maxHistorySeconds: 45 })
      for (let i = 0; i <= 400; i += 1) {
        const t = 100 + i * 0.2 // 80 s span
        send({
          type: 'frame',
          id: id++,
          role: 'official',
          pts: t,
          wall: t * 1000,
          epoch: '1:0:0',
          width: WIDTH,
          height: HEIGHT,
          pixels: renderUniqueRgba(t),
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
          pixels: renderUniqueRgba(t - 50), // 50 s apart -> outside 45 s local coarse window!
          masks: [],
        })
      }

      posted.length = 0
      send({ type: 'match', id: id++, fresh: false })
      const localShort = posted.find((m): m is Extract<HashResponse, { type: 'result' }> => m.type === 'result')
      expect(localShort!.match.status).toBe('rejected')
      expect(localShort!.historySpan.official).toBeLessThanOrEqual(46)

      // Peer export still carries the full 60 s peer export span (unchanged by 45 s local setting).
      posted.length = 0
      send({ type: 'export-peer-window', id: id++, role: 'official', maxSeconds: 60 })
      const exported = posted.find((m): m is Extract<HashResponse, { type: 'peer-window' }> => m.type === 'peer-window')
      expect(exported!.frames.length).toBeGreaterThan(250)
      expect(exported!.frames.at(-1)!.pts - exported!.frames[0]!.pts).toBeCloseTo(60, 0)

      // Peer match against remote frames offset by 55 s still succeeds using the 75 s retained history.
      const remoteAt55s: HashFrame[] = []
      for (let i = 0; i < 40; i += 1) {
        const t = 120 + i * 0.2
        remoteAt55s.push({ pts: t, fp: fingerprint(renderUniqueGray(t)) })
      }
      posted.length = 0
      send({ type: 'match-peer', id: id++, role: 'official', remoteFrames: remoteAt55s })
      const peerUnderShortLocal = posted.find((m): m is Extract<HashResponse, { type: 'peer-match' }> => m.type === 'peer-match')
      expect(peerUnderShortLocal!.match.status).toBe('ok')
      expect(peerUnderShortLocal!.localSpan).toBeGreaterThanOrEqual(70)

      // 2. Long local history (195 s): Peer match local slice stays capped at 75 s / 400 frames.
      send({ type: 'configure', maxHistorySeconds: 195 })
      for (let i = 401; i <= 750; i += 1) {
        const t = 100 + i * 0.2 // reaches t=250 (150 s total)
        send({
          type: 'frame',
          id: id++,
          role: 'official',
          pts: t,
          wall: t * 1000,
          epoch: '1:0:0',
          width: WIDTH,
          height: HEIGHT,
          pixels: renderUniqueRgba(t),
          masks: [],
        })
      }
      posted.length = 0
      send({ type: 'match-peer', id: id++, role: 'official', remoteFrames: remoteAt55s })
      const peerUnderLongLocal = posted.find((m): m is Extract<HashResponse, { type: 'peer-match' }> => m.type === 'peer-match')
      expect(peerUnderLongLocal!.localSpan).toBeLessThanOrEqual(76)
      expect(peerUnderLongLocal!.match.status).toBe('rejected')
    } finally {
      vi.stubGlobal('postMessage', origPostMessage)
    }
  }, 15_000)

  it('anchors Peer Sync export and match to current playhead after a 100 s rewind inside a 195 s history window', async () => {
    const tileHash = (step: number, bx: number, by: number): number => {
      let h = (Math.imul(step, 374761393) + Math.imul(bx, 668265263) + Math.imul(by, 2147483647)) | 0
      h = Math.imul(h ^ (h >>> 13), 1274126177)
      return ((h ^ (h >>> 16)) >>> 0) / 4294967295
    }
    const renderUniqueGray = (phase: number): Uint8Array => {
      const gray = new Uint8Array(WIDTH * HEIGHT)
      const scaled = phase * 1.25
      const step0 = Math.floor(scaled)
      const frac = scaled - step0
      for (let y = 0; y < HEIGHT; y++) {
        const by = Math.min(5, Math.floor((y * 6) / HEIGHT))
        for (let x = 0; x < WIDTH; x++) {
          const bx = Math.min(7, Math.floor((x * 8) / WIDTH))
          const v0 = tileHash(step0, bx, by)
          const v1 = tileHash(step0 + 1, bx, by)
          gray[y * WIDTH + x] = Math.max(0, Math.min(255, Math.round(20 + (v0 + (v1 - v0) * frac) * 215)))
        }
      }
      return gray
    }
    const renderUniqueRgba = (phase: number): Uint8ClampedArray<ArrayBuffer> => {
      const gray = renderUniqueGray(phase)
      const out = new Uint8ClampedArray(new ArrayBuffer(WIDTH * HEIGHT * 4))
      for (let idx = 0; idx < gray.length; idx++) {
        const v = gray[idx]!
        const i = idx * 4
        out[i] = v
        out[i + 1] = v
        out[i + 2] = v
        out[i + 3] = 255
      }
      return out
    }
    const posted: HashResponse[] = []
    const origPostMessage = globalThis.postMessage
    vi.stubGlobal('postMessage', (msg: HashResponse) => { posted.push(msg) })
    try {
      await import('./frameHash.worker')
      const handler = self.onmessage as ((event: MessageEvent<HashRequest>) => void) | null
      expect(handler).toBeTypeOf('function')
      const send = (data: HashRequest) => handler!(new MessageEvent('message', { data }))

      let id = 1
      send({ type: 'configure', maxHistorySeconds: 195 })

      // Populate 190 s of history from pts=110 to pts=300 at 5 fps.
      for (let i = 0; i <= 950; i += 1) {
        const t = 110 + i * 0.2
        send({
          type: 'frame',
          id: id++,
          role: 'official',
          pts: t,
          wall: t * 1000,
          epoch: '1:0:0',
          width: WIDTH,
          height: HEIGHT,
          pixels: renderUniqueRgba(t),
          masks: [],
        })
      }

      // Rewind 100 s on the same timeline (pts 300 -> 200) and sample a few frames at 200..201.
      for (let i = 0; i <= 5; i += 1) {
        const t = 200 + i * 0.2
        send({
          type: 'frame',
          id: id++,
          role: 'official',
          pts: t,
          wall: (301 + i * 0.2) * 1000,
          epoch: '1:0:1',
          width: WIDTH,
          height: HEIGHT,
          pixels: renderUniqueRgba(t),
          masks: [],
        })
      }

      // Peer export MUST anchor at current playhead (~201), strictly excluding pre-rewind 240..300 frames.
      posted.length = 0
      send({ type: 'export-peer-window', id: id++, role: 'official', maxSeconds: 60 })
      const exported = posted.find((m): m is Extract<HashResponse, { type: 'peer-window' }> => m.type === 'peer-window')
      expect(exported!.frames.length).toBeGreaterThan(250)
      expect(exported!.frames[0]!.pts).toBeGreaterThanOrEqual(140.9)
      expect(exported!.frames.at(-1)!.pts).toBeLessThanOrEqual(201.01)
      expect(exported!.frames.at(-1)!.pts).toBeGreaterThanOrEqual(200.5)

      // Peer match against a remote peer playing around t=190..198 MUST succeed!
      const remoteNearRewind: HashFrame[] = []
      for (let i = 0; i < 40; i += 1) {
        const t = 190 + i * 0.2
        remoteNearRewind.push({ pts: t, fp: fingerprint(renderUniqueGray(t)) })
      }
      posted.length = 0
      send({ type: 'match-peer', id: id++, role: 'official', remoteFrames: remoteNearRewind })
      const peerMatch = posted.find((m): m is Extract<HashResponse, { type: 'peer-match' }> => m.type === 'peer-match')
      expect(peerMatch!.match.status).toBe('ok')
      expect(peerMatch!.match.offset).toBeCloseTo(0, 1)
      expect(peerMatch!.localSpan).toBeGreaterThanOrEqual(70)
      expect(peerMatch!.localSpan).toBeLessThanOrEqual(76)
    } finally {
      vi.stubGlobal('postMessage', origPostMessage)
    }
  }, 15_000)

  it('uses time-based temporalBaselineSeconds to pass noisy 60fps slow-motion streams while rejecting unrelated motion', () => {
    // Procedural 256x256 high-contrast texture scrolled smoothly along a non-periodic path so 50 ms diffs
    // (3 frames @ 60fps) are overwhelmed by mild per-frame codec noise + tiny webcam overlay, while 0.35 s diffs agree cleanly.
    const mapSize = 256
    const texture = new Uint8Array(mapSize * mapSize)
    for (let y = 0; y < mapSize; y++) {
      for (let x = 0; x < mapSize; x++) {
        const v = Math.sin(x * 0.22) * 58 + Math.cos(y * 0.19) * 52
          + Math.sin((x + y) * 0.14) * 38 + Math.cos(x * 0.27 - y * 0.23) * 28
        texture[y * mapSize + x] = Math.max(0, Math.min(255, Math.round(128 + v)))
      }
    }
    const prng = (seed: number): number => {
      let h = Math.imul(seed | 0, 374761393)
      h = Math.imul(h ^ (h >>> 13), 1274126177)
      return ((h ^ (h >>> 16)) >>> 0) / 4294967295
    }
    const renderSlowScene = (t: number, streamSeed: number, webcam: boolean): Uint8Array => {
      const gray = new Uint8Array(WIDTH * HEIGHT)
      const ox = (t * 9.0 + Math.sin(t * 0.7) * 2.5) % (mapSize - WIDTH)
      const oy = (t * 6.5 + Math.cos(t * 0.5) * 2.0) % (mapSize - HEIGHT)
      const fx = ((ox % (mapSize - WIDTH)) + (mapSize - WIDTH)) % (mapSize - WIDTH)
      const fy = ((oy % (mapSize - HEIGHT)) + (mapSize - HEIGHT)) % (mapSize - HEIGHT)
      const x0 = Math.floor(fx), y0 = Math.floor(fy)
      const wx = fx - x0, wy = fy - y0
      const frameKey = Math.round(t * 60) + streamSeed * 100_000
      for (let y = 0; y < HEIGHT; y++) {
        for (let x = 0; x < WIDTH; x++) {
          let val: number
          if (webcam && x >= WIDTH - 14 && y >= HEIGHT - 12) {
            // Independent small streamer webcam corner (~1.8% of frame).
            val = Math.round(128 + 30 * Math.sin(x * 0.4 + t * 4.2) * Math.cos(y * 0.3 - t * 3.1))
          } else {
            const p00 = texture[(y0 + y) * mapSize + (x0 + x)]!
            const p10 = texture[(y0 + y) * mapSize + (x0 + x + 1)]!
            const p01 = texture[(y0 + y + 1) * mapSize + (x0 + x)]!
            const p11 = texture[(y0 + y + 1) * mapSize + (x0 + x + 1)]!
            const base = (p00 * (1 - wx) + p10 * wx) * (1 - wy) + (p01 * (1 - wx) + p11 * wx) * wy
            const noise = (prng(frameKey * 9217 + y * WIDTH + x) - 0.5) * 16
            val = Math.round(base + noise)
          }
          gray[y * WIDTH + x] = Math.max(0, Math.min(255, val))
        }
      }
      return gray
    }

    const a: HashFrame[] = []
    const b: HashFrame[] = []
    const unrelated: HashFrame[] = []
    for (let i = 0; i < 120; i++) {
      const t = 10 + i / 60
      a.push({ pts: t, fp: fingerprint(renderSlowScene(t, 1, false)) })
      b.push({ pts: t + 0.25, fp: fingerprint(renderSlowScene(t, 2, true)) })
      // Unrelated scene with same static texture offset differently in time/direction.
      unrelated.push({ pts: t, fp: fingerprint(renderSlowScene(40 - t, 3, false)) })
    }

    // Without time-based baseline, 3-frame (50ms) diffs at 60fps are dominated by noise + webcam and fail.
    const legacy = matchFrames(a, b, { temporalStep: 3 })
    expect(legacy.status).toBe('rejected')
    expect(legacy.reason).toBe('inconsistent-motion')

    // With 0.35 s temporal baseline, the same 60fps stream matches accurately.
    const timeBased = matchFrames(a, b, { temporalStep: 3, temporalBaselineSeconds: 0.35 })
    expect(timeBased.status).toBe('ok')
    expect(timeBased.offset).toBeCloseTo(-0.25, 2)
    expect(timeBased.temporalCorrelation ?? 0).toBeGreaterThanOrEqual(0.85)

    // Unrelated motion is still rejected cleanly.
    const rejected = matchFrames(a, unrelated, { temporalStep: 3, temporalBaselineSeconds: 0.35 })
    expect(rejected.status).toBe('rejected')
  })

  it('computes fineConverging from visual head gap invariant to PTS origins and accepts strong coarse matches immediately', async () => {
    const posted: HashResponse[] = []
    const origPostMessage = globalThis.postMessage
    vi.stubGlobal('postMessage', (msg: HashResponse) => { posted.push(msg) })
    try {
      await import('./frameHash.worker')
      const handler = self.onmessage as ((event: MessageEvent<HashRequest>) => void) | null
      expect(handler).toBeTypeOf('function')
      const send = (data: HashRequest) => handler!(new MessageEvent('message', { data }))

      let id = 1
      // Populate 8 s of coarse history (~40 frames @ 5fps) with streams visually 0.4 s apart,
      // while official PTS starts at 200 and commentary PTS starts at 10 (raw PTS offset ~190 s >> 9 s).
      for (let i = 0; i <= 40; i += 1) {
        const t = i * 0.2
        send({
          type: 'frame',
          id: id++,
          role: 'official',
          pts: 200 + t,
          wall: (10 + t) * 1000,
          epoch: '1:0:0',
          width: WIDTH,
          height: HEIGHT,
          pixels: renderDynamicRgba(10 + t),
          masks: [],
        })
        send({
          type: 'frame',
          id: id++,
          role: 'commentary',
          pts: 10 + t,
          wall: (10 + t) * 1000,
          epoch: '1:0:0',
          width: WIDTH,
          height: HEIGHT,
          pixels: renderDynamicRgba(10 + t - 0.4),
          masks: [],
        })
      }
      // Reset fine buffers only (preserveHistory: true), then feed only 1.1 s (15 fine frames) so
      // fine is converging (< 20 pairs) while coarse history already has a tight >= 25-pair match.
      send({ type: 'reset', preserveHistory: true })
      for (let i = 0; i < 15; i += 1) {
        const t = 8.2 + i * 0.075
        send({
          type: 'frame',
          id: id++,
          role: 'official',
          pts: 200 + t,
          wall: (10 + t) * 1000,
          epoch: '1:0:1',
          width: WIDTH,
          height: HEIGHT,
          pixels: renderDynamicRgba(10 + t),
          masks: [],
        })
        send({
          type: 'frame',
          id: id++,
          role: 'commentary',
          pts: 10 + t,
          wall: (10 + t) * 1000,
          epoch: '1:0:1',
          width: WIDTH,
          height: HEIGHT,
          pixels: renderDynamicRgba(10 + t - 0.4),
          masks: [],
        })
      }

      posted.length = 0
      send({ type: 'match', id: id++, fresh: false })
      const res = posted.find((m): m is Extract<HashResponse, { type: 'result' }> => m.type === 'result')
      expect(res).toBeDefined()
      expect(res!.coarse).toBe(true)
      expect(res!.match.status).toBe('ok')
      expect(res!.match.pairs?.length ?? 0).toBeGreaterThanOrEqual(25)
      // Visual gap = (ptsA - ptsB) - offset = 190 - 189.6 = +0.4 s.
      expect((200 - 10) - (res!.match.offset ?? 0)).toBeCloseTo(0.4, 1)
    } finally {
      vi.stubGlobal('postMessage', origPostMessage)
    }
  })

  it('falls back to temporalStep when temporalBaselineSeconds aliases a strictly periodic animation (zero energy)', () => {
    // Prefix with 12 unique frames so the offset is unambiguous, then follow with 33 frames of an
    // 11-frame cycle at 30fps (period 11/30 = 0.3667 s, exact alias for temporalBaselineSeconds=0.35).
    const cycle: Uint8Array[] = Array.from({ length: 11 }, (_, k) => renderDynamicGray(1 + k * 0.28))
    const a: HashFrame[] = []
    const b: HashFrame[] = []
    for (let i = 0; i < 45; i++) {
      const t = 10 + i / 30
      const fp = fingerprint(i < 12 ? renderDynamicGray(50 + i * 0.4) : cycle[(i - 12) % 11]!)
      a.push({ pts: t, fp })
      b.push({ pts: t + 0.1, fp })
    }
    const matched = matchFrames(a, b, { temporalStep: 3, temporalBaselineSeconds: 0.35 })
    expect(matched.status).toBe('ok')
    expect(matched.offset).toBeCloseTo(-0.1, 2)
    expect(matched.temporalCorrelation ?? 0).toBeGreaterThanOrEqual(0.95)
  })
})
