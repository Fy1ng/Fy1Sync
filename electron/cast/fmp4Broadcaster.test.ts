import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { buildCastFfmpegArgs } from './castMuxer'
import { Fmp4Broadcaster } from './fmp4Broadcaster'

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
      // Push first half in irregular chunks before subscriber joins
      const mid = Math.floor(streamBytes.length / 2)
      for (let i = 0; i < mid; i += 1021) {
        broadcaster.push(streamBytes.subarray(i, Math.min(mid, i + 1021)))
      }

      expect(broadcaster.ready).toBe(true)
      expect(broadcaster.mimeType).toMatch(/^video\/mp4; codecs="avc1\.[0-9a-f]{6}, mp4a\.40\.2"$/)
      expect(broadcaster.firstVideoSeconds).not.toBeNull()
      expect(broadcaster.latestVideoSeconds).not.toBeNull()
      expect(broadcaster.latestVideoSeconds!).toBeGreaterThan(0)

      // Mid-stream subscriber receives ftyp+moov + latest keyframe GOP immediately, then live tail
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
      // Guard against empty_moov + aac_adtstoasc writing an empty esds DecoderSpecificInfo (causes MSE code=4).
      const esdsIdx = initialJoined.indexOf(Buffer.from('esds'))
      expect(esdsIdx).toBeGreaterThan(0)
      const esdsSize = initialJoined.readUInt32BE(esdsIdx - 4)
      const esdsPayload = initialJoined.subarray(esdsIdx + 8, esdsIdx - 4 + esdsSize)
      // Tag 0x05 is DecoderSpecificInfo (AudioSpecificConfig >= 2 bytes for AAC-LC).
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
