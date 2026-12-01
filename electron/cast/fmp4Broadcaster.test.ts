import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { buildCastFfmpegArgs } from './castMuxer'
import {
  extractMoovInfo,
  Fmp4Broadcaster,
  parseAvccCodecString,
  parseHvccCodecString,
} from './fmp4Broadcaster'

const repoRoot = fileURLToPath(new URL('../../', import.meta.url))
const bundledFfmpeg = process.env.STREAM_SYNC_FFMPEG?.trim()
  || path.join(repoRoot, '.packaging', 'tools', 'ffmpeg', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')
const fixtureFfmpeg = process.env.STREAM_SYNC_FIXTURE_FFMPEG?.trim() || 'ffmpeg'

function available(tool: string): boolean {
  try {
    execFileSync(tool, ['-version'], { stdio: 'ignore', windowsHide: true, timeout: 10_000 })
    return true
  } catch {
    return false
  }
}

const hasTools = [bundledFfmpeg, fixtureFfmpeg].every(available)

function makeBox(type: string, ...payloads: Buffer[]): Buffer {
  const body = Buffer.concat(payloads)
  const header = Buffer.alloc(8)
  header.writeUInt32BE(8 + body.length, 0)
  header.write(type, 4, 4, 'ascii')
  return Buffer.concat([header, body])
}

function makeFullBox(type: string, version: number, flags: number, payload: Buffer): Buffer {
  const vf = Buffer.alloc(4)
  vf[0] = version
  vf[1] = (flags >>> 16) & 0xff
  vf[2] = (flags >>> 8) & 0xff
  vf[3] = flags & 0xff
  return makeBox(type, vf, payload)
}

function makeSyntheticInit(videoSampleEntry: 'avc1' | 'hvc1' | 'hev1', configType: string, configPayload: Buffer): Buffer {
  const ftyp = makeBox('ftyp', Buffer.from('isom\0\0\x02\0isomiso6mp41', 'latin1'))
  const tkhdPayload = Buffer.alloc(80)
  tkhdPayload.writeUInt32BE(1, 8) // track_ID = 1 (after version+flags at +0..3, creation+mod at +0..7 in payload)
  const tkhd = makeFullBox('tkhd', 0, 3, tkhdPayload)
  const mdhdPayload = Buffer.alloc(20)
  mdhdPayload.writeUInt32BE(90_000, 8) // timescale = 90000
  const mdhd = makeFullBox('mdhd', 0, 0, mdhdPayload)
  const hdlrPayload = Buffer.alloc(24)
  hdlrPayload.write('vide', 4, 4, 'ascii')
  const hdlr = makeFullBox('hdlr', 0, 0, hdlrPayload)
  const visualHeader = Buffer.alloc(78)
  const sampleEntry = makeBox(videoSampleEntry, visualHeader, makeBox(configType, configPayload))
  const entryCount = Buffer.alloc(4)
  entryCount.writeUInt32BE(1, 0)
  const stsd = makeFullBox('stsd', 0, 0, Buffer.concat([entryCount, sampleEntry]))
  const stbl = makeBox('stbl', stsd)
  const minf = makeBox('minf', stbl)
  const mdia = makeBox('mdia', mdhd, hdlr, minf)
  const videoTrak = makeBox('trak', tkhd, mdia)

  // Audio track (track_ID = 2)
  const aTkhdPayload = Buffer.alloc(80)
  aTkhdPayload.writeUInt32BE(2, 8)
  const aTkhd = makeFullBox('tkhd', 0, 3, aTkhdPayload)
  const aHdlrPayload = Buffer.alloc(24)
  aHdlrPayload.write('soun', 4, 4, 'ascii')
  const aHdlr = makeFullBox('hdlr', 0, 0, aHdlrPayload)
  const aStsd = makeFullBox('stsd', 0, 0, Buffer.concat([entryCount, makeBox('mp4a', Buffer.alloc(28))]))
  const aTrak = makeBox('trak', aTkhd, makeBox('mdia', mdhd, aHdlr, makeBox('minf', makeBox('stbl', aStsd))))

  const moov = makeBox('moov', videoTrak, aTrak)
  return Buffer.concat([ftyp, moov])
}

function makeFragment(trackId: number, decodeTimeTicks: number, isKeyframe: boolean, payloadBytes = 32): Buffer {
  const tfhdPayload = Buffer.alloc(4)
  tfhdPayload.writeUInt32BE(trackId, 0)
  const tfhd = makeFullBox('tfhd', 0, 0x020000, tfhdPayload)

  const tfdtPayload = Buffer.alloc(4)
  tfdtPayload.writeUInt32BE(decodeTimeTicks >>> 0, 0)
  const tfdt = makeFullBox('tfdt', 0, 0, tfdtPayload)

  const trunPayload = Buffer.alloc(8)
  trunPayload.writeUInt32BE(1, 0) // sample_count = 1
  // ISO 14496-12: 0x00010000 is sample_is_non_sync_sample
  trunPayload.writeUInt32BE(isKeyframe ? 0x02000000 : 0x01010000, 4)
  const trun = makeFullBox('trun', 0, 0x000004, trunPayload)

  const traf = makeBox('traf', tfhd, tfdt, trun)
  const moof = makeBox('moof', traf)
  const mdat = makeBox('mdat', Buffer.alloc(payloadBytes, isKeyframe ? 0xaa : 0x55))
  return Buffer.concat([moof, mdat])
}

describe('Fmp4Broadcaster codec parsing, long-GOP IDR retention, ready gating, and framing resync', () => {
  it('dynamically extracts exact RFC 6381 codec strings from hvcC and avcC boxes', () => {
    // HEVC Main profile (idc=1), compat=0x60000000 -> reversed=0x6, tier=L, level=120, constraint=0x90
    const hvccMain = Buffer.from([1, 0x01, 0x60, 0x00, 0x00, 0x00, 0x90, 0x00, 0x00, 0x00, 0x00, 0x00, 120])
    expect(parseHvccCodecString(hvccMain, 'hvc1')).toBe('hvc1.1.6.L120.90')

    // HEVC Main 10 (idc=2), High tier (bit5=1), compat=0x20000000 -> reversed=0x4, level=150, constraint=0xB0
    const hvccMain10 = Buffer.from([1, 0x22, 0x20, 0x00, 0x00, 0x00, 0xb0, 0x00, 0x00, 0x00, 0x00, 0x00, 150])
    expect(parseHvccCodecString(hvccMain10, 'hvc1')).toBe('hvc1.2.4.H150.B0')
    expect(parseHvccCodecString(hvccMain10, 'hev1')).toBe('hev1.2.4.H150.B0')

    const avccBaseline = Buffer.from([1, 0x42, 0xe0, 0x1e])
    expect(parseAvccCodecString(avccBaseline, 'avc1')).toBe('avc1.42e01e')

    const hevcInit = makeSyntheticInit('hvc1', 'hvcC', hvccMain10)
    const moovIdx = hevcInit.indexOf(Buffer.from('moov')) - 4
    const info = extractMoovInfo(hevcInit.subarray(moovIdx))
    expect(info.mimeType).toBe('video/mp4; codecs="hvc1.2.4.H150.B0, mp4a.40.2"')
    expect(info.videoTrackId).toBe(1)
    expect(info.videoTimescale).toBe(90_000)
  })

  it('does not mark ready on leading audio-only fragments and retains full long GOP (>24 fragments) starting on IDR', async () => {
    const broadcaster = new Fmp4Broadcaster({ maxGopBytes: 1024 * 1024 })
    const init = makeSyntheticInit('avc1', 'avcC', Buffer.from([1, 0x64, 0x00, 0x2a]))
    broadcaster.push(init)
    expect(broadcaster.ready).toBe(false)

    // Push pure-audio fragments (track 2) before any video IDR keyframe -> MUST stay not ready!
    broadcaster.push(makeFragment(2, 0, true))
    broadcaster.push(makeFragment(2, 45_000, true))
    expect(broadcaster.ready).toBe(false)
    expect(broadcaster.firstVideoSeconds).toBeNull()

    // Push a non-keyframe video delta before first IDR -> still not ready
    broadcaster.push(makeFragment(1, 45_000, false))
    expect(broadcaster.ready).toBe(false)

    // Push first video IDR keyframe followed by 35 delta fragments (18s GOP at 0.5s/frag > old 24-fragment slice!)
    const idrFrag = makeFragment(1, 90_000, true, 64)
    broadcaster.push(idrFrag)
    expect(broadcaster.ready).toBe(true)
    expect(broadcaster.firstVideoSeconds).toBeCloseTo(0.5, 5)
    for (let i = 1; i <= 35; i++) {
      broadcaster.push(makeFragment(1, 90_000 + i * 45_000, false, 32))
    }
    expect(broadcaster.cachedGopFragmentCount).toBe(36)

    // Mid-stream joiner must receive init + leading IDR keyframe (payload filled with 0xaa) + all 35 deltas
    const received: Buffer[] = []
    broadcaster.subscribe({ write: c => received.push(c), end: () => {} })
    expect(received.length).toBe(1 + 36)
    expect(received[1]!.equals(idrFrag)).toBe(true)

    // If a pathological GOP exceeds maxGopBytes, cache invalidates cleanly instead of slicing off the IDR
    const capped = new Fmp4Broadcaster({ maxGopBytes: 200 })
    capped.push(init)
    capped.push(makeFragment(1, 0, true, 64))
    expect(capped.ready).toBe(true)
    capped.push(makeFragment(1, 45_000, false, 150))
    expect(capped.ready).toBe(false)
    expect(capped.cachedGopFragmentCount).toBe(0)
    // Next IDR restores ready cleanly
    capped.push(makeFragment(1, 90_000, true, 64))
    expect(capped.ready).toBe(true)
    expect(capped.cachedGopFragmentCount).toBe(1)
  })

  it('notifies onDesync on framing overflow/corruption and resyncs cleanly to the next valid box boundary', () => {
    const desyncs: string[] = []
    const broadcaster = new Fmp4Broadcaster({
      maxPendingBytes: 1024,
      onDesync: reason => desyncs.push(reason),
    })
    const init = makeSyntheticInit('avc1', 'avcC', Buffer.from([1, 0x64, 0x00, 0x2a]))
    broadcaster.push(init)

    // Inject corrupt box header / overflowing garbage tail followed by a clean IDR moof+mdat
    const garbage = Buffer.alloc(1200, 0xff)
    broadcaster.push(garbage)
    expect(desyncs.length).toBeGreaterThanOrEqual(1)
    expect(broadcaster.ready).toBe(false)

    // Mid-box trailing junk followed immediately by a clean IDR fragment
    const cleanIdr = makeFragment(1, 180_000, true, 48)
    broadcaster.push(Buffer.concat([Buffer.from('trailing-half-mdat-bytes'), cleanIdr]))
    expect(broadcaster.ready).toBe(true)
    expect(broadcaster.latestVideoSeconds).toBeCloseTo(2.0, 5)
  })

  it('configures delay_moov+skip_trailer (never empty_moov) and hvc1 tag for HEVC fMP4 stream output', () => {
    const args = buildCastFfmpegArgs({
      videoContainer: 'mpegts',
      audioContainer: 'mpegts',
      videoCodec: 'hevc',
      audioItsoffsetSeconds: 0,
      outputContainer: 'mpegts',
      outputDir: '/tmp/cast',
      runId: 0,
      enableFmp4Stream: true,
    })
    const movflagsIdx = args.indexOf('-movflags')
    expect(movflagsIdx).toBeGreaterThan(-1)
    expect(args[movflagsIdx + 1]).toContain('delay_moov')
    expect(args[movflagsIdx + 1]).toContain('skip_trailer')
    expect(args[movflagsIdx + 1]).not.toContain('empty_moov')
    const tagIdx = args.indexOf('-tag:v')
    expect(tagIdx).toBeGreaterThan(-1)
    expect(args[tagIdx + 1]).toBe('hvc1')
  })
})

describe.skipIf(!hasTools)('Fmp4Broadcaster with real bundled FFmpeg', () => {
  it('extracts exact RFC 6381 MIME codecs from moov, caches init + keyframe GOP, and streams fragments to mid-stream joiners', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'fy1-fmp4-'))
    try {
      const inTs = path.join(dir, 'in.ts')
      execFileSync(fixtureFfmpeg, [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-f', 'lavfi', '-i', 'color=c=black:s=320x180:d=4:r=30',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=4',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '30', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', '96k',
        inTs,
      ], { cwd: dir, windowsHide: true, timeout: 30_000 })

      const res = spawnSync(bundledFfmpeg, [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-f', 'mpegts', '-i', inTs,
        '-c', 'copy', '-bsf:a', 'aac_adtstoasc',
        '-f', 'mp4', '-movflags', 'frag_keyframe+delay_moov+default_base_moof+skip_trailer',
        '-frag_duration', '500000', 'pipe:1',
      ], { cwd: dir, windowsHide: true, timeout: 30_000, maxBuffer: 32 * 1024 * 1024 })
      expect(res.status).toBe(0)
      const streamBytes = res.stdout

      const broadcaster = new Fmp4Broadcaster()
      const mid = Math.floor(streamBytes.length / 2)
      for (let i = 0; i < mid; i += 1021) {
        broadcaster.push(streamBytes.subarray(i, Math.min(mid, i + 1021)))
      }

      expect(broadcaster.ready).toBe(true)
      expect(broadcaster.mimeType).toMatch(/^video\/mp4; codecs="avc1\.[0-9a-f]{6}, mp4a\.40\.2"$/)
      expect(broadcaster.firstVideoSeconds).not.toBeNull()
      expect(broadcaster.latestVideoSeconds).not.toBeNull()
      expect(broadcaster.latestVideoSeconds!).toBeGreaterThan(0)

      const received: Buffer[] = []
      let ended = false
      const unsub = broadcaster.subscribe({
        write: chunk => received.push(chunk),
        end: () => { ended = true },
      })
      const initialJoined = Buffer.concat(received)
      expect(initialJoined.subarray(4, 8).toString('ascii')).toBe('ftyp')
      expect(initialJoined.includes(Buffer.from('moov'))).toBe(true)
      expect(initialJoined.includes(Buffer.from('moof'))).toBe(true)
      const esdsIdx = initialJoined.indexOf(Buffer.from('esds'))
      expect(esdsIdx).toBeGreaterThan(0)
      const esdsSize = initialJoined.readUInt32BE(esdsIdx - 4)
      const esdsPayload = initialJoined.subarray(esdsIdx + 8, esdsIdx - 4 + esdsSize)
      expect(esdsPayload.includes(0x05)).toBe(true)
      expect(esdsPayload.length).toBeGreaterThanOrEqual(26)

      broadcaster.push(streamBytes.subarray(mid))
      expect(Buffer.concat(received).length).toBeGreaterThan(initialJoined.length)

      broadcaster.close()
      expect(ended).toBe(true)
      unsub()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }, 30_000)

  it('extracts dynamic hvc1 RFC 6381 codec string from real FFmpeg HEVC fMP4 stream with -tag:v hvc1', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'fy1-fmp4-hevc-'))
    try {
      const inTs = path.join(dir, 'in_hevc.ts')
      const gen = spawnSync(fixtureFfmpeg, [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:d=3:r=30',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=3',
        '-c:v', 'libx265', '-preset', 'ultrafast', '-x265-params', 'log-level=error:keyint=30:min-keyint=30:scenecut=0:bframes=0',
        '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', '96k',
        inTs,
      ], { cwd: dir, windowsHide: true, timeout: 30_000 })
      if (gen.status !== 0) return // Skip cleanly if fixture FFmpeg lacks libx265

      const res = spawnSync(bundledFfmpeg, [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-f', 'mpegts', '-i', inTs,
        '-c', 'copy', '-tag:v', 'hvc1', '-bsf:a', 'aac_adtstoasc',
        '-f', 'mp4', '-movflags', 'frag_keyframe+delay_moov+default_base_moof+skip_trailer',
        '-frag_duration', '500000', 'pipe:1',
      ], { cwd: dir, windowsHide: true, timeout: 30_000, maxBuffer: 32 * 1024 * 1024 })
      expect(res.status).toBe(0)

      const broadcaster = new Fmp4Broadcaster()
      broadcaster.push(res.stdout)
      expect(broadcaster.ready).toBe(true)
      expect(broadcaster.mimeType).toMatch(/^video\/mp4; codecs="hvc1\.\d+\.[0-9A-F]+\.[LH]\d+(?:\.[0-9A-F]+)+, mp4a\.40\.2"$/)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }, 30_000)
})
