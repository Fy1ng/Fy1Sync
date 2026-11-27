import { afterEach, describe, expect, it, vi } from 'vitest'
import type { HashFrame } from './frameHashCore.mjs'
import type { HashRequest, HashResponse } from './frameHashProtocol'

describe('frameHash.worker peer-match isolation', () => {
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
})
