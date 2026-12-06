import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  LlhlsSegmenter,
  parseMoofMetadata,
  parseMoovMetadata,
  type LlhlsPublishedPart,
  type LlhlsSealedSegment,
} from './llhlsSegmenter'

const tempDirs: string[] = []
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

function box(type: string, ...payloads: Buffer[]): Buffer {
  const body = Buffer.concat(payloads)
  const out = Buffer.alloc(8 + body.length)
  out.writeUInt32BE(out.length, 0)
  out.write(type, 4, 4, 'ascii')
  body.copy(out, 8)
  return out
}

function makeTkhd(trackId: number): Buffer {
  const b = Buffer.alloc(84)
  b.writeUInt32BE(trackId, 12)
  return box('tkhd', b)
}

function makeMdhd(timescale: number): Buffer {
  const b = Buffer.alloc(24)
  b.writeUInt32BE(timescale, 12)
  return box('mdhd', b)
}

function makeHdlr(handler: 'vide' | 'soun'): Buffer {
  const b = Buffer.alloc(24)
  b.write(handler, 8, 4, 'ascii')
  return box('hdlr', b)
}

function makeTrex(trackId: number, defaultDur: number, defaultFlags: number): Buffer {
  const b = Buffer.alloc(24)
  b.writeUInt32BE(trackId, 4)
  b.writeUInt32BE(1, 8)
  b.writeUInt32BE(defaultDur, 12)
  b.writeUInt32BE(0, 16)
  b.writeUInt32BE(defaultFlags, 20)
  return box('trex', b)
}

function makeMoov(tracks: Array<{ id: number; kind: 'vide' | 'soun'; timescale: number; defaultDur?: number; defaultFlags?: number }>): Buffer {
  const traks = tracks.map(t => box('trak', makeTkhd(t.id), box('mdia', makeMdhd(t.timescale), makeHdlr(t.kind))))
  const trexes = tracks.map(t => makeTrex(t.id, t.defaultDur ?? 0, t.defaultFlags ?? 0))
  return box('moov', ...traks, box('mvex', ...trexes))
}

function makeFtyp(): Buffer {
  const b = Buffer.alloc(12)
  b.write('iso5', 0, 4, 'ascii')
  b.write('cmfc', 8, 4, 'ascii')
  return box('ftyp', b)
}

function makeTraf(opts: {
  trackId: number
  tfdt?: number
  sampleDurations?: number[]
  sampleCtos?: number[]
  firstSampleFlags?: number
  defaultSampleDuration?: number
  defaultSampleFlags?: number
  includeBaseDataOffset?: boolean
}): Buffer {
  // tfhd
  let tfhdFlags = 0x020000 // default-base-is-moof
  if (opts.includeBaseDataOffset) tfhdFlags |= 0x000001
  if (opts.defaultSampleDuration !== undefined) tfhdFlags |= 0x000008
  if (opts.defaultSampleFlags !== undefined) tfhdFlags |= 0x000020
  const tfhdParts: Buffer[] = []
  const tfhdHdr = Buffer.alloc(8)
  tfhdHdr[1] = (tfhdFlags >> 16) & 0xff
  tfhdHdr[2] = (tfhdFlags >> 8) & 0xff
  tfhdHdr[3] = tfhdFlags & 0xff
  tfhdHdr.writeUInt32BE(opts.trackId, 4)
  tfhdParts.push(tfhdHdr)
  if (opts.includeBaseDataOffset) tfhdParts.push(Buffer.alloc(8))
  if (opts.defaultSampleDuration !== undefined) {
    const d = Buffer.alloc(4)
    d.writeUInt32BE(opts.defaultSampleDuration, 0)
    tfhdParts.push(d)
  }
  if (opts.defaultSampleFlags !== undefined) {
    const f = Buffer.alloc(4)
    f.writeUInt32BE(opts.defaultSampleFlags, 0)
    tfhdParts.push(f)
  }

  // tfdt v1
  const tfdtBuf = Buffer.alloc(12)
  tfdtBuf[0] = 1
  tfdtBuf.writeBigUInt64BE(BigInt(opts.tfdt ?? 0), 4)

  // trun v1 (supports signed CTO)
  const samples = opts.sampleDurations ?? [1]
  let trunFlags = 0x000001 // data_offset
  if (opts.firstSampleFlags !== undefined) trunFlags |= 0x000004
  if (opts.sampleDurations) trunFlags |= 0x000100
  if (opts.sampleCtos) trunFlags |= 0x000800
  const trunParts: Buffer[] = []
  const trunHdr = Buffer.alloc(12)
  trunHdr[0] = 1
  trunHdr[1] = (trunFlags >> 16) & 0xff
  trunHdr[2] = (trunFlags >> 8) & 0xff
  trunHdr[3] = trunFlags & 0xff
  trunHdr.writeUInt32BE(samples.length, 4)
  trunHdr.writeInt32BE(0, 8) // data_offset
  trunParts.push(trunHdr)
  if (opts.firstSampleFlags !== undefined) {
    const f = Buffer.alloc(4)
    f.writeUInt32BE(opts.firstSampleFlags, 0)
    trunParts.push(f)
  }
  for (let i = 0; i < samples.length; i++) {
    if (opts.sampleDurations) {
      const d = Buffer.alloc(4)
      d.writeUInt32BE(samples[i]!, 0)
      trunParts.push(d)
    }
    if (opts.sampleCtos) {
      const c = Buffer.alloc(4)
      c.writeInt32BE(opts.sampleCtos[i] ?? 0, 0)
      trunParts.push(c)
    }
  }
  return box('traf', box('tfhd', ...tfhdParts), box('tfdt', tfdtBuf), box('trun', ...trunParts))
}

function makeFragment(trafs: Buffer[], payloadBytes = 64): Buffer {
  const moof = box('moof', ...trafs)
  const mdat = box('mdat', Buffer.alloc(payloadBytes, 0xab))
  return Buffer.concat([moof, mdat])
}

describe('LlhlsSegmenter & ISO BMFF metadata parser', () => {
  it('parses per-track timescales, B-frame CTO presentation times, and strict sync flags without assuming missing flags are keyframes', () => {
    const moov = makeMoov([
      { id: 1, kind: 'vide', timescale: 90_000, defaultDur: 3000, defaultFlags: 0x01010000 }, // non-sync default
      { id: 2, kind: 'soun', timescale: 48_000, defaultDur: 1024, defaultFlags: 0x02000000 },
    ])
    const moovMeta = parseMoovMetadata(moov)
    expect(moovMeta.hasVideo).toBe(true)
    expect(moovMeta.hasAudio).toBe(true)
    expect(moovMeta.tracks.get(1)?.timescale).toBe(90_000)

    // Keyframe moof with B-frame signed composition offsets (15 frames @ 30fps = 0.5s)
    const keyMoof = box('moof',
      makeTraf({
        trackId: 1,
        tfdt: 90_000,
        sampleDurations: Array(15).fill(3000),
        sampleCtos: [6000, -3000, 0, 6000, -3000, 0, 6000, -3000, 0, 6000, -3000, 0, 6000, -3000, 0],
        firstSampleFlags: 0x02000000, // sync sample (bit 16 == 0)
      }),
      makeTraf({ trackId: 2, tfdt: 48_000, sampleDurations: Array(23).fill(1024) }),
    )
    const parsedKey = parseMoofMetadata(keyMoof, moovMeta)
    expect(parsedKey.isVideoKeyframe).toBe(true)
    expect(parsedKey.videoFrameCount).toBe(15)
    expect(parsedKey.durationSeconds).toBeCloseTo(0.5, 5)
    expect(parsedKey.relocatable).toBe(true)
    expect(parsedKey.outTimeUs).toBeGreaterThanOrEqual(1_500_000)

    // Non-keyframe moof inheriting trex default non-sync flag
    const pMoof = box('moof',
      makeTraf({ trackId: 1, tfdt: 135_000, sampleDurations: Array(15).fill(3000) }),
    )
    expect(parseMoofMetadata(pMoof, moovMeta).isVideoKeyframe).toBe(false)

    // Track with NO trex/tfhd/trun flags at all must NOT be treated as a keyframe
    const flaglessMoov = parseMoovMetadata(box('moov', box('trak', makeTkhd(1), box('mdia', makeMdhd(90_000), makeHdlr('vide')))))
    const flaglessMoof = box('moof', makeTraf({ trackId: 1, tfdt: 0, sampleDurations: [3000] }))
    expect(parseMoofMetadata(flaglessMoof, flaglessMoov).isVideoKeyframe).toBe(false)

    // Non-relocatable tfhd with base_data_offset_present is flagged
    const nonRelocMoof = box('moof', makeTraf({ trackId: 1, tfdt: 0, sampleDurations: [3000], includeBaseDataOffset: true }))
    expect(parseMoofMetadata(nonRelocMoof, moovMeta).relocatable).toBe(false)
  })

  it('handles arbitrary pipe chunk splits, drops pre-IDR fragments, emits real-time parts, and seals exact byte-identical GOP files on disk', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'fy1-llhls-seg-'))
    tempDirs.push(dir)

    const moov = makeMoov([
      { id: 1, kind: 'vide', timescale: 90_000, defaultFlags: 0x01010000 },
      { id: 2, kind: 'soun', timescale: 48_000, defaultFlags: 0x02000000 },
    ])
    const initRaw = Buffer.concat([makeFtyp(), moov])
    // Leading P-frame before first IDR -> must be dropped
    const preIdr = makeFragment([makeTraf({ trackId: 1, tfdt: 0, sampleDurations: Array(15).fill(3000) })], 32)
    // GOP 1: 1 keyframe part + 2 P-frame parts + 1 trailing audio-only flush part
    const g1p0 = makeFragment([makeTraf({ trackId: 1, tfdt: 45_000, sampleDurations: Array(15).fill(3000), firstSampleFlags: 0x02000000 })], 80)
    const g1p1 = makeFragment([makeTraf({ trackId: 1, tfdt: 90_000, sampleDurations: Array(15).fill(3000) })], 96)
    const g1p2 = makeFragment([makeTraf({ trackId: 1, tfdt: 135_000, sampleDurations: Array(15).fill(3000) })], 112)
    const g1AudioFlush = makeFragment([makeTraf({ trackId: 2, tfdt: 48_000, sampleDurations: Array(4).fill(1024) })], 24)
    // GOP 2: starts with verified keyframe -> seals GOP 1!
    const g2p0 = makeFragment([makeTraf({ trackId: 1, tfdt: 180_000, sampleDurations: Array(15).fill(3000), firstSampleFlags: 0x02000000 })], 128)
    const g2p1 = makeFragment([makeTraf({ trackId: 1, tfdt: 225_000, sampleDurations: Array(15).fill(3000) })], 64)

    const fullStream = Buffer.concat([initRaw, preIdr, g1p0, g1p1, g1p2, g1AudioFlush, g2p0, g2p1])
    let initCount = 0
    const parts: LlhlsPublishedPart[] = []
    const sealed: LlhlsSealedSegment[] = []
    const errors: string[] = []

    const segmenter = new LlhlsSegmenter({
      runId: 3,
      directory: dir,
      startSequence: 1,
      callbacks: {
        onInit: () => { initCount++ },
        onPart: p => { parts.push(p) },
        onSegmentSealed: s => { sealed.push(s) },
        onError: r => { errors.push(r) },
      },
    })

    // Feed stream in tiny irregular 17-byte slices to stress box framing
    for (let offset = 0; offset < fullStream.length; offset += 17) {
      segmenter.push(fullStream.subarray(offset, Math.min(fullStream.length, offset + 17)))
    }
    await segmenter.finish(true)

    expect(errors).toEqual([])
    expect(initCount).toBe(1)
    expect(parts.map(p => p.uri)).toEqual([
      'part_3_1_0.m4s',
      'part_3_1_1.m4s',
      'part_3_1_2.m4s',
      'part_3_1_3.m4s',
      'part_3_2_0.m4s',
      'part_3_2_1.m4s',
    ])
    expect(parts.map(p => p.independent)).toEqual([true, false, false, false, true, false])
    expect(sealed).toHaveLength(2)
    expect(sealed[0]!.sequence).toBe(1)
    expect(sealed[0]!.uri).toBe('segment_3_000000001.m4s')
    expect(sealed[0]!.parts).toHaveLength(4)
    expect(sealed[1]!.sequence).toBe(2)
    expect(sealed[1]!.parts).toHaveLength(2)

    // Verify exact byte-range slicing from sealed disk file matches every emitted part
    const seg1Disk = await readFile(path.join(dir, 'segment_3_000000001.m4s'))
    for (let i = 0; i < 4; i++) {
      const p = sealed[0]!.parts[i]!
      const slice = seg1Disk.subarray(p.byteOffset, p.byteOffset + p.byteLength)
      expect(Buffer.compare(slice, Buffer.from(parts[i]!.bytes))).toBe(0)
    }

    // Verify no leftover .tmp files remain on disk
    const entries = await readdir(dir)
    expect(entries.some(name => name.endsWith('.tmp'))).toBe(false)
    expect(entries).toContain('init_3.mp4')
  })

  it('seals audio-only streams by media duration and marks every audio part independent', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'fy1-llhls-audio-'))
    tempDirs.push(dir)
    const moov = makeMoov([{ id: 1, kind: 'soun', timescale: 48_000, defaultFlags: 0x02000000 }])
    const chunks = Array.from({ length: 6 }, (_, i) =>
      makeFragment([makeTraf({ trackId: 1, tfdt: i * 24_000, sampleDurations: Array(24).fill(1000) })], 40),
    )
    const sealed: LlhlsSealedSegment[] = []
    const parts: LlhlsPublishedPart[] = []
    const segmenter = new LlhlsSegmenter({
      runId: 0,
      directory: dir,
      startSequence: 1,
      audioSealSeconds: 2.0,
      callbacks: {
        onPart: p => { parts.push(p) },
        onSegmentSealed: s => { sealed.push(s) },
      },
    })
    segmenter.push(Buffer.concat([makeFtyp(), moov, ...chunks]))
    await segmenter.finish(true)

    expect(parts).toHaveLength(6)
    expect(parts.every(p => p.independent)).toBe(true)
    expect(sealed).toHaveLength(2)
    expect(sealed[0]!.duration).toBeCloseTo(2.0, 2)
    expect(sealed[1]!.duration).toBeCloseTo(1.0, 2)
  })

  it('enforces open-segment byte and duration caps and cleans up temporary files on error', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'fy1-llhls-cap-'))
    tempDirs.push(dir)
    const moov = makeMoov([{ id: 1, kind: 'vide', timescale: 90_000, defaultFlags: 0x01010000 }])
    const k0 = makeFragment([makeTraf({ trackId: 1, tfdt: 0, sampleDurations: Array(15).fill(3000), firstSampleFlags: 0x02000000 })], 1024)
    const p1 = makeFragment([makeTraf({ trackId: 1, tfdt: 45_000, sampleDurations: Array(15).fill(3000) })], 1024)
    const errors: string[] = []
    const segmenter = new LlhlsSegmenter({
      runId: 0,
      directory: dir,
      startSequence: 1,
      maxOpenSegmentBytes: 1500,
      callbacks: { onError: r => { errors.push(r) } },
    })
    segmenter.push(Buffer.concat([makeFtyp(), moov, k0, p1]))
    await segmenter.finish(false)

    expect(errors).toEqual(['fmp4-open-segment-cap-exceeded'])
    const entries = await readdir(dir)
    expect(entries.some(name => name.endsWith('.tmp'))).toBe(false)
  })
})
