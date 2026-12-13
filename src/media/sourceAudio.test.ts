import type { BufferAppendingData } from 'hls.js'
import { describe, expect, it, vi } from 'vitest'
import { readMp4AudioPackets, readMp4AudioTrack } from './mp4Audio'
import { decodeSourceAudio, SourceAudioTap, type SourceAudioBlock } from './sourceAudio'

function words(...values: number[]): number[] {
  return values.flatMap(n => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255])
}
function box(type: string, ...parts: number[][]): number[] {
  const payload = parts.flat()
  return [...words(payload.length + 8), ...Array.from(type, c => c.charCodeAt(0)), ...payload]
}
const sound = [115, 111, 117, 110]
function init() {
  const config = [0x03, 22, 0, 1, 0, 0x04, 17, 0x40, ...new Array<number>(12).fill(0), 0x05, 2, 0x11, 0x90]
  const entry = box('mp4a', words(0, 1, 0, 0, 0x20010, 0, 48000 << 16), box('esds', words(0), config))
  const mdia = box('mdia', box('mdhd', words(0, 0, 0, 48000)), box('hdlr', words(0, 0), sound),
    box('minf', box('stbl', box('stsd', words(0, 1), entry))))
  const edits = box('edts', box('elst', words(0, 2, 100, -1, 65536, 0, 480, 65536)))
  return Uint8Array.from(box('moov', box('mvhd', words(0, 0, 0, 1000)),
    box('trak', box('tkhd', words(0, 0, 0, 2)), edits, mdia),
    box('mvex', box('trex', words(0, 2, 1, 1024, 3, 0)))))
}
function fragment(time: number) {
  const video = box('traf', box('tfhd', words(0x20000, 1)))
  const makeMoof = (offset: number) => box('moof', video, box('traf', box('tfhd', words(0x20000, 2)),
    box('tfdt', words(1 << 24, 0, time)), box('trun', words(1, 2, offset))))
  const moof = makeMoof(0)
  return Uint8Array.from([...makeMoof(moof.length + 9), ...box('mdat', [99, 5, 4, 3, 2, 1, 0])])
}
const append = (tap: SourceAudioTap, cc: number, data: Uint8Array<ArrayBuffer>) =>
  tap.append({ type: 'audiovideo', frag: { cc } as BufferAppendingData['frag'], data, offset: 3 })

describe('source-timestamped HLS audio', () => {
  it('extracts only audio access units from a multiplexed fragment on the MSE timeline', () => {
    const track = readMp4AudioTrack(init())!
    expect(track.config).toMatchObject({ codec: 'mp4a.40.2', sampleRate: 48000, numberOfChannels: 2 })
    expect(track.config.description).toEqual(Uint8Array.of(0x11, 0x90))
    const packets = readMp4AudioPackets(fragment(240000), track, 3)
    expect(packets.map(p => [...p.data])).toEqual([[5, 4, 3], [2, 1, 0]])
    expect(packets[0]!.start).toBeCloseTo(8.09, 8) // 5s tfdt + 100ms empty edit - 10ms trim + 3s MSE offset.
    expect(packets[1]!.start - packets[0]!.start).toBeCloseTo(1024 / 48000, 8)
    expect(() => readMp4AudioPackets(fragment(0).slice(0, -2), track, 0)).toThrow()
  })

  it('decodes buffered audio on subscription and never publishes an obsolete decode after replacement', async () => {
    let resolve!: (blocks: SourceAudioBlock[]) => void
    const decode = vi.fn(() => new Promise<SourceAudioBlock[]>(done => { resolve = done }))
    const tap = new SourceAudioTap(() => {}, decode)
    const listener = vi.fn()
    append(tap, 3, init()); append(tap, 3, fragment(48000))
    expect(decode).not.toHaveBeenCalled()
    const stop = tap.subscribe(listener)
    expect(decode).toHaveBeenCalledTimes(1)
    tap.reset()
    append(tap, 4, init()); append(tap, 4, fragment(96000))
    const stale = { start: 4.09, samples: Float32Array.of(0) }
    resolve([stale])
    await Promise.resolve()
    expect(listener.mock.calls).toEqual([[null]])
    expect(decode).toHaveBeenCalledTimes(2)
    const fresh = { start: 5.09, samples: Float32Array.of(1) }
    resolve([fresh])
    await Promise.resolve()
    expect(tap.status).toBe('ready')
    expect(listener.mock.calls).toEqual([[null], [fresh]])
    stop()
    const late = vi.fn()
    tap.subscribe(late)()
    expect(late).toHaveBeenCalledExactlyOnceWith(fresh)
    expect(decode).toHaveBeenCalledTimes(2)
  })

  it('tolerates an isolated corrupt segment or decode glitch without latching unavailable until repeated failures', async () => {
    const decode = vi.fn()
      .mockRejectedValueOnce(new Error('transient packet glitch'))
      .mockResolvedValue([{ start: 2, samples: Float32Array.of(0.5) }])
    const tap = new SourceAudioTap(() => {}, decode)
    const listener = vi.fn()
    tap.subscribe(listener)
    append(tap, 1, init())
    // Malformed media segment (not a moov box) does not immediately lock out audio decoding.
    append(tap, 1, Uint8Array.from([0, 0, 0, 12, 109, 111, 111, 102, 1, 2, 3, 4]))
    expect(tap.status).toBe('pending')
    // A single segment decode failure also keeps the track alive so the next segment succeeds.
    append(tap, 1, fragment(48000))
    await vi.waitFor(() => expect(decode).toHaveBeenCalledTimes(1))
    expect(tap.status).toBe('pending')
    append(tap, 1, fragment(96000))
    await vi.waitFor(() => expect(tap.status).toBe('ready'))
    expect(listener).toHaveBeenCalledWith({ start: 2, samples: Float32Array.of(0.5) })
    // Structural init without audio immediately marks unavailable.
    const videoOnlyMoov = Uint8Array.from(box('moov', box('mvhd', words(0, 0, 0, 1000))))
    append(tap, 1, videoOnlyMoov)
    expect(tap.status).toBe('unavailable')
  })

  it('rejects a single oversized audio segment that exceeds the idle byte budget', () => {
    const decode = vi.fn(async () => [{ start: 0, samples: Float32Array.of(0) }])
    const tap = new SourceAudioTap(() => {}, decode)
    append(tap, 0, init())
    // Build one valid fMP4 fragment with 50 samples of 50 KiB each (~2.5 MiB > 2 MiB idle cap).
    const sampleSize = 50 * 1024
    const sampleCount = 50
    const trunEntries: number[] = []
    for (let i = 0; i < sampleCount; i++) trunEntries.push(...words(sampleSize))
    const makeMoof = (offset: number) => box('moof', box('traf',
      box('tfhd', words(0x20000, 2)),
      box('tfdt', words(1 << 24, 0, 0)),
      box('trun', words(0x201, sampleCount, offset), trunEntries)))
    const moof = makeMoof(0)
    const mdatHeader = Uint8Array.from([...words(sampleCount * sampleSize + 8), 109, 100, 97, 116])
    const oversized = new Uint8Array(moof.length + mdatHeader.length + sampleCount * sampleSize)
    oversized.set(Uint8Array.from(makeMoof(moof.length + 8)), 0)
    oversized.set(mdatHeader, moof.length)
    append(tap, 0, oversized)
    tap.subscribe(() => {})
    expect(decode).not.toHaveBeenCalled()
  })

  it('resamples 48 kHz decoded audio to 16 kHz in pure JS without OfflineAudioContext', async () => {
    const originalDecoder = globalThis.AudioDecoder
    const originalChunk = globalThis.EncodedAudioChunk
    const inputSamples = 4800
    class FakeDecoder {
      constructor(private readonly initOpts: { output: (frame: unknown) => void }) {}
      configure() {}
      decode(chunk: { timestamp: number }) {
        const samples = Float32Array.from({ length: inputSamples }, (_, i) => Math.sin(2 * Math.PI * 500 * i / 48000))
        this.initOpts.output({
          numberOfFrames: inputSamples,
          sampleRate: 48000,
          numberOfChannels: 1,
          timestamp: chunk.timestamp,
          copyTo(target: Float32Array) { target.set(samples) },
          close() {},
        })
      }
      async flush() {}
      close() {}
      state = 'configured'
    }
    vi.stubGlobal('AudioDecoder', FakeDecoder)
    vi.stubGlobal('EncodedAudioChunk', class {
      timestamp: number
      constructor(opts: { timestamp: number }) { this.timestamp = opts.timestamp }
    })
    try {
      const track = readMp4AudioTrack(init())!
      const packets = [{ start: 1.5, duration: 0.1, data: Uint8Array.of(1) }]
      const blocks = await decodeSourceAudio({ ...track, leadingEmptyEdit: false, editOffset: 0 }, packets)
      expect(blocks).toHaveLength(1)
      expect(blocks[0]!.start).toBeCloseTo(1.5, 6)
      expect(blocks[0]!.samples.length).toBe(1600)
      expect(blocks[0]!.samples[40]).toBeCloseTo(Math.sin(2 * Math.PI * 500 * 40 / 16000), 2)
    } finally {
      vi.stubGlobal('AudioDecoder', originalDecoder)
      vi.stubGlobal('EncodedAudioChunk', originalChunk)
    }
  })

  it('keeps jittered container frame timestamps inside one contiguous decoded block while splitting real discontinuities', async () => {
    const originalDecoder = globalThis.AudioDecoder
    const originalChunk = globalThis.EncodedAudioChunk
    const frameSamples = 1024
    class JitterEchoDecoder {
      constructor(private readonly initOpts: { output: (frame: unknown) => void }) {}
      configure() {}
      decode(chunk: { timestamp: number }) {
        const samples = new Float32Array(frameSamples).fill(0.25)
        this.initOpts.output({
          numberOfFrames: frameSamples,
          sampleRate: 44100,
          numberOfChannels: 1,
          timestamp: chunk.timestamp,
          copyTo(target: Float32Array) { target.set(samples) },
          close() {},
        })
      }
      async flush() {}
      close() {}
      state = 'configured'
    }
    vi.stubGlobal('AudioDecoder', JitterEchoDecoder)
    vi.stubGlobal('EncodedAudioChunk', class {
      timestamp: number
      constructor(opts: { timestamp: number }) { this.timestamp = opts.timestamp }
    })
    try {
      const track = readMp4AudioTrack(init())!
      const frameSec = frameSamples / 44100
      // 150 frames (> 128 old group limit) with ±18 ms jitter, followed by a real 200 ms discontinuity.
      const packets = Array.from({ length: 150 }, (_, i) => ({
        start: 10 + i * frameSec + (i % 2 === 0 ? 0.015 : -0.015),
        duration: frameSec,
        data: Uint8Array.of(1),
      }))
      packets.push({ start: 10 + 150 * frameSec + 0.2, duration: frameSec, data: Uint8Array.of(1) })
      const blocks = await decodeSourceAudio({ ...track, leadingEmptyEdit: false, editOffset: 0 }, packets)
      expect(blocks).toHaveLength(2)
      expect(blocks[0]!.samples.length).toBeGreaterThan(3 * 16000)
      expect(blocks[1]!.start).toBeCloseTo(10 + 150 * frameSec + 0.2, 3)
    } finally {
      vi.stubGlobal('AudioDecoder', originalDecoder)
      vi.stubGlobal('EncodedAudioChunk', originalChunk)
    }
  })

  it('prunes covered LL-HLS sub-parts on contiguous full-segment replacement without deleting across internal jumps', async () => {
    const decodedStarts: number[] = []
    const decode = vi.fn(async (_track, packets) => {
      decodedStarts.push(packets[0]!.start)
      return [{ start: packets[0]!.start, samples: Float32Array.of(0) }]
    })
    const tap = new SourceAudioTap(() => {}, decode)
    append(tap, 0, init())
    // Build a 2-moof fragment where moof 0 is at 1s and moof 1 jumps to 5s (internal discontinuity!).
    const frag1 = fragment(48000)
    const frag3 = fragment(144000) // unrelated segment at 3s (inside [1s..5s] hole)
    const frag5 = fragment(240000)
    const jumping = new Uint8Array(frag1.length + frag5.length)
    jumping.set(frag1, 0)
    jumping.set(frag5, frag1.length)
    append(tap, 0, frag3)
    append(tap, 0, jumping)
    tap.subscribe(() => {})
    await vi.waitFor(() => expect(decodedStarts).toHaveLength(2))
    // frag3 (at 3s + 3.09s = 6.09s) must still be decoded, not falsely pruned by the jumping fragment.
    expect(decodedStarts.some(s => Math.abs(s - 6.09) < 0.05)).toBe(true)

    // Cancelling forward (+4s) and backward (-4s) internal jumps must also be treated as non-contiguous.
    const cancelDecoded: number[] = []
    const cancelTap = new SourceAudioTap(() => {}, vi.fn(async (_track, packets) => {
      cancelDecoded.push(packets[0]!.start)
      return [{ start: packets[0]!.start, samples: Float32Array.of(0) }]
    }))
    append(cancelTap, 0, init())
    const fragEnd = fragment(48000 + 2048) // ends right at ~1s + 3*2048/48000
    const cancelling = new Uint8Array(frag1.length + frag5.length + fragEnd.length)
    cancelling.set(frag1, 0)
    cancelling.set(frag5, frag1.length)
    cancelling.set(fragEnd, frag1.length + frag5.length)
    append(cancelTap, 0, fragment(48000 + 1024)) // sits inside [frag1..fragEnd] nominal span
    append(cancelTap, 0, cancelling)
    cancelTap.subscribe(() => {})
    await vi.waitFor(() => expect(cancelDecoded).toHaveLength(2))
  })
})
