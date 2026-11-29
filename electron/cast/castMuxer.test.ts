import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BufferManager, type BufferChild, type BufferClock, type BufferRoleSnapshot } from '../bufferManager'
import { buildCastFfmpegArgs, CastMuxer, type CastBufferSource, type CastRebuildReason } from './castMuxer'

class FakeChild extends EventEmitter {
  stdin = new PassThrough()
  stderr = new PassThrough()
  stdout = new PassThrough()
  stdio = [this.stdin, this.stdout, this.stderr, new PassThrough()]
  kill() { this.emit('close', 0); return true }
}

const tempDirs: string[] = []
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

describe('buildCastFfmpegArgs', () => {
  it('applies -itsoffset only to the audio pipe input and adds annexb bsf for fMP4->TS', () => {
    const args = buildCastFfmpegArgs({
      videoContainer: 'fmp4',
      audioContainer: 'mpegts',
      videoCodec: 'h264',
      audioInput: '\\\\.\\pipe\\stream-syncer-11111111-2222-3333-4444-555555555555',
      audioItsoffsetSeconds: 0.75,
      outputContainer: 'mpegts',
      outputDir: '/tmp/cast/run1',
      runId: 0,
    })
    const firstInputIdx = args.indexOf('pipe:0')
    const offsetIdx = args.indexOf('-itsoffset')
    const secondInputIdx = args.indexOf('\\\\.\\pipe\\stream-syncer-11111111-2222-3333-4444-555555555555')
    expect(firstInputIdx).toBeGreaterThan(-1)
    expect(offsetIdx).toBeGreaterThan(firstInputIdx)
    expect(secondInputIdx).toBeGreaterThan(offsetIdx)
    expect(args[offsetIdx + 1]).toBe('0.750000')
    expect(args).toContain('-bsf:v')
    expect(args).toContain('h264_mp4toannexb')
    expect(args.at(-1)).toBe('/tmp/cast/run1/raw_0.m3u8')
    expect(args).not.toContain('-ss')
  })

  it.runIf(process.platform === 'win32')('normalizes Windows output path separators for FFmpeg', () => {
    const args = buildCastFfmpegArgs({
      videoContainer: 'mpegts',
      audioContainer: 'mpegts',
      videoCodec: 'h264',
      audioItsoffsetSeconds: 0,
      outputContainer: 'mpegts',
      outputDir: 'C:\\tmp\\cast\\run1',
      runId: 0,
    })
    expect(args.at(-1)).toBe('C:/tmp/cast/run1/raw_0.m3u8')
  })

  it('passes -tag:v hvc1 on HLS fMP4 output for HEVC video streams', () => {
    const args = buildCastFfmpegArgs({
      videoContainer: 'mpegts',
      audioContainer: 'mpegts',
      videoCodec: 'hevc',
      audioItsoffsetSeconds: 0,
      outputContainer: 'fmp4',
      outputDir: '/tmp/cast',
      runId: 2,
      enableFmp4Stream: false,
    })
    const hlsIdx = args.indexOf('hls')
    const tagIdx = args.indexOf('-tag:v')
    expect(tagIdx).toBeGreaterThan(-1)
    expect(tagIdx).toBeLessThan(hlsIdx)
    expect(args[tagIdx + 1]).toBe('hvc1')
    expect(args).toContain('fmp4')
    expect(args).toContain('init_2.mp4')
  })

  it('rejects arbitrary non-pipe audio paths', () => {
    expect(() => buildCastFfmpegArgs({
      videoContainer: 'mpegts',
      audioContainer: 'mpegts',
      videoCodec: 'h264',
      audioInput: 'C:\\Windows\\System32\\cmd.exe',
      audioItsoffsetSeconds: 0,
      outputContainer: 'mpegts',
      outputDir: '/tmp/cast',
      runId: 0,
    })).toThrow()
  })
})

describe('BufferManager read-only snapshot subscription', () => {
  it('emits published snapshots and clears snapshot on stop', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'fy1-snap-'))
    tempDirs.push(root)
    const timers = new Map<number, () => void>()
    let serial = 0
    let now = 0
    const clock: BufferClock = {
      now: () => now,
      setTimeout: fn => { timers.set(++serial, fn); return serial },
      clearTimeout: id => { timers.delete(id as number) },
    }
    const args: string[][] = []
    const manager = new BufferManager({
      userDataDir: root,
      ffmpegPath: 'ffmpeg',
      clock,
      deleteGraceMs: 0,
      spawn: (_file, command) => {
        const child = new FakeChild()
        args.push(command)
        return child as unknown as BufferChild
      },
      killTree: async child => { child.kill() },
    })
    const snapshots: Array<BufferRoleSnapshot | null> = []
    const unsub = manager.subscribeSnapshots((role, snap) => {
      if (role === 'official') snapshots.push(snap)
    })
    try {
      await manager.start('official', async () => ({ url: 'https://example.com/live.m3u8' }))
      await vi.waitFor(() => expect(args.length).toBe(1))
      const dir = path.dirname(args[0]!.at(-1)!)
      await writeFile(path.join(dir, 'segment_0_000000000.ts'), Buffer.from('seg0'))
      await writeFile(path.join(dir, 'raw_0.m3u8'), '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:2.0,\nsegment_0_000000000.ts\n')
      for (const fn of [...timers.values()]) fn()
      timers.clear()
      now += 1000
      await vi.waitFor(() => expect(manager.snapshot('official')?.segments.length).toBe(1))
      expect(manager.snapshot('official')!.segments[0]).toMatchObject({
        sequence: 0,
        uri: 'segment_0_000000000.ts',
        duration: 2,
      })
      await manager.stop('official')
      expect(manager.snapshot('official')).toBeNull()
      expect(snapshots.at(-1)).toBeNull()
    } finally {
      unsub()
      await manager.dispose()
    }
  })
})

describe('CastMuxer rebuild safety and complete-segment TS streaming', () => {
  async function createHarness() {
    const root = await mkdtemp(path.join(os.tmpdir(), 'fy1-cast-unit-'))
    tempDirs.push(root)
    const vDir = path.join(root, 'v')
    const aDir = path.join(root, 'a')
    const castRoot = path.join(root, 'cast')
    await mkdir(vDir, { recursive: true })
    await mkdir(aDir, { recursive: true })
    await writeFile(path.join(vDir, 'segment_0_000000000.ts'), Buffer.from('v0'))
    await writeFile(path.join(vDir, 'segment_0_000000001.ts'), Buffer.from('v1'))
    await writeFile(path.join(aDir, 'segment_0_000000000.ts'), Buffer.from('a0'))
    await writeFile(path.join(aDir, 'segment_1_000000000.ts'), Buffer.from('a1-after-disc'))

    let videoSnap: BufferRoleSnapshot | null = {
      role: 'official',
      generation: 'gen-v',
      directory: vDir,
      nextSequence: 2,
      removedDiscontinuities: 0,
      segments: [
        { sequence: 0, uri: 'segment_0_000000000.ts', duration: 2, discontinuity: false },
        { sequence: 1, uri: 'segment_0_000000001.ts', duration: 2, discontinuity: false },
      ],
    }
    let audioSnap: BufferRoleSnapshot | null = {
      role: 'commentary',
      generation: 'gen-a',
      directory: aDir,
      nextSequence: 2,
      removedDiscontinuities: 0,
      segments: [
        { sequence: 0, uri: 'segment_0_000000000.ts', duration: 2, discontinuity: false },
        { sequence: 1, uri: 'segment_1_000000000.ts', duration: 2, discontinuity: true },
      ],
    }
    const listeners = new Set<(role: 'official' | 'commentary', snap: BufferRoleSnapshot | null) => void>()
    const bufferSource: CastBufferSource = {
      snapshot: role => (role === 'official' ? videoSnap : audioSnap),
      subscribeSnapshots: fn => { listeners.add(fn); return () => listeners.delete(fn) },
    }
    const setVideoSnap = (snap: BufferRoleSnapshot | null) => {
      videoSnap = snap
      for (const fn of listeners) fn('official', snap)
    }
    const setAudioSnap = (snap: BufferRoleSnapshot | null) => {
      audioSnap = snap
      for (const fn of listeners) fn('commentary', snap)
    }
    return { root, castRoot, vDir, aDir, bufferSource, setVideoSnap, setAudioSnap }
  }

  it('stops feeding when a new discontinuity is published without splicing post-discontinuity audio', async () => {
    const h = await createHarness()
    const audioWithDiscontinuity = h.bufferSource.snapshot('commentary')!
    h.setAudioSnap({ ...audioWithDiscontinuity, segments: audioWithDiscontinuity.segments.slice(0, 1), nextSequence: 1 })
    const rebuilds: CastRebuildReason[] = []
    const audioReceived: string[] = []
    const fakeChild = new FakeChild()
    const audioPipe = new PassThrough()
    audioPipe.on('data', chunk => audioReceived.push(chunk.toString()))

    const muxer = new CastMuxer({
      bufferSource: h.bufferSource,
      castRootDir: h.castRoot,
      plan: {
        videoGeneration: 'gen-v',
        audioGeneration: 'gen-a',
        videoStartSequence: 0,
        audioStartSequence: 0,
        audioItsoffsetSeconds: 0,
        expectedDeltaSeconds: 0,
        strategyUsed: 'direct',
      },
      ffmpegPath: 'ffmpeg',
      probe: async () => ({ container: 'mpegts', videoCodec: 'h264', audioCodec: 'aac' }),
      transport: async () => ({ audioInput: 'pipe:3', extraPipe: false, audio: audioPipe, close() { audioPipe.destroy() } }),
      spawn: () => fakeChild as unknown as BufferChild,
      killTree: async child => { child.kill() },
      onRebuildNeeded: reason => rebuilds.push(reason),
    })

    try {
      await muxer.start()
      await vi.waitFor(() => expect(audioReceived).toEqual(['a0']))
      expect(rebuilds).toEqual([])
      h.setAudioSnap(audioWithDiscontinuity)
      await vi.waitFor(() => expect(rebuilds).toEqual(['discontinuity']), { timeout: 2000 })
      expect(audioReceived.join('')).toBe('a0')
      expect(audioReceived.join('')).not.toContain('a1-after-disc')
    } finally {
      await muxer.stop()
    }
  })

  it('requests generation-changed rebuild when a role switches generation', async () => {
    const h = await createHarness()
    h.setAudioSnap({
      role: 'commentary',
      generation: 'gen-a',
      directory: h.aDir,
      nextSequence: 1,
      removedDiscontinuities: 0,
      segments: [{ sequence: 0, uri: 'segment_0_000000000.ts', duration: 2, discontinuity: false }],
    })
    const rebuilds: CastRebuildReason[] = []
    const fakeChild = new FakeChild()
    const audioPipe = new PassThrough()
    const muxer = new CastMuxer({
      bufferSource: h.bufferSource,
      castRootDir: h.castRoot,
      plan: {
        videoGeneration: 'gen-v',
        audioGeneration: 'gen-a',
        videoStartSequence: 0,
        audioStartSequence: 0,
        audioItsoffsetSeconds: 0,
        expectedDeltaSeconds: 0,
        strategyUsed: 'direct',
      },
      ffmpegPath: 'ffmpeg',
      probe: async () => ({ container: 'mpegts', videoCodec: 'h264', audioCodec: 'aac' }),
      transport: async () => ({ audioInput: 'pipe:3', extraPipe: false, audio: audioPipe, close() { audioPipe.destroy() } }),
      spawn: () => fakeChild as unknown as BufferChild,
      killTree: async child => { child.kill() },
      onRebuildNeeded: reason => rebuilds.push(reason),
    })

    try {
      await muxer.start()
      h.setVideoSnap({
        role: 'official',
        generation: 'gen-v-2',
        directory: h.vDir,
        nextSequence: 0,
        removedDiscontinuities: 0,
        segments: [],
      })
      await vi.waitFor(() => expect(rebuilds).toEqual(['generation-changed']), { timeout: 2000 })
    } finally {
      await muxer.stop()
    }
  })

  it('streams /live.ts starting from the latest complete sealed segment in sequence order', async () => {
    const h = await createHarness()
    h.setAudioSnap({
      role: 'commentary',
      generation: 'gen-a',
      directory: h.aDir,
      nextSequence: 1,
      removedDiscontinuities: 0,
      segments: [{ sequence: 0, uri: 'segment_0_000000000.ts', duration: 2, discontinuity: false }],
    })
    const fakeChild = new FakeChild()
    const audioPipe = new PassThrough()
    const muxer = new CastMuxer({
      bufferSource: h.bufferSource,
      castRootDir: h.castRoot,
      pollIntervalMs: 20,
      plan: {
        videoGeneration: 'gen-v',
        audioGeneration: 'gen-a',
        videoStartSequence: 0,
        audioStartSequence: 0,
        audioItsoffsetSeconds: 0,
        expectedDeltaSeconds: 0,
        strategyUsed: 'direct',
      },
      ffmpegPath: 'ffmpeg',
      probe: async () => ({ container: 'mpegts', videoCodec: 'h264', audioCodec: 'aac' }),
      transport: async () => ({ audioInput: 'pipe:3', extraPipe: false, audio: audioPipe, close() { audioPipe.destroy() } }),
      spawn: () => fakeChild as unknown as BufferChild,
      killTree: async child => { child.kill() },
    })

    const clientAbort = new AbortController()
    try {
      await muxer.start()
      await writeFile(path.join(muxer.directory, 'segment_0_000000000.ts'), Buffer.from('SEG0'))
      await writeFile(path.join(muxer.directory, 'segment_0_000000001.ts'), Buffer.from('SEG1'))
      await writeFile(
        path.join(muxer.directory, 'raw_0.m3u8'),
        '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:2.0,\nsegment_0_000000000.ts\n#EXTINF:2.0,\nsegment_0_000000001.ts\n',
      )
      await vi.waitFor(() => expect(muxer.outputSnapshot()?.segments.length).toBe(2), { timeout: 2000 })

      const received: string[] = []
      const consumer = (async () => {
        for await (const chunk of muxer.streamCompleteTsSegments(clientAbort.signal)) {
          received.push(chunk.toString())
          if (received.length === 2) clientAbort.abort()
        }
      })()

      await vi.waitFor(() => expect(received).toEqual(['SEG1']), { timeout: 2000 })
      await writeFile(path.join(muxer.directory, 'segment_0_000000002.ts'), Buffer.from('SEG2'))
      await writeFile(
        path.join(muxer.directory, 'raw_0.m3u8'),
        '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:2.0,\nsegment_0_000000000.ts\n#EXTINF:2.0,\nsegment_0_000000001.ts\n#EXTINF:2.0,\nsegment_0_000000002.ts\n',
      )
      await consumer
      // Starts at latest sealed segment (SEG1), skips old SEG0, then seamlessly appends SEG2.
      expect(received).toEqual(['SEG1', 'SEG2'])
    } finally {
      clientAbort.abort()
      await muxer.stop()
    }
  })
})
