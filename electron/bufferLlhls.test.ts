import { execFileSync, spawn as spawnChild } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BufferManager, buildFfmpegArgs, type BufferChild, type BufferState } from './bufferManager'
import { BufferRoute } from './bufferRoute'
import { LlhlsSegmenter } from './llhlsSegmenter'
import { locateTool } from './toolLocator'
import { DEFAULT_MEDIA_NETWORK } from '../server/mediaNetworkOptions'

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

function makeSyntheticInit(): Buffer {
  const ftyp = box('ftyp', Buffer.from('iso5\0\0\0\0cmfc', 'ascii'))
  const tkhd = Buffer.alloc(84); tkhd.writeUInt32BE(1, 12)
  const mdhd = Buffer.alloc(24); mdhd.writeUInt32BE(90_000, 12)
  const hdlr = Buffer.alloc(24); hdlr.write('vide', 8, 4, 'ascii')
  const trex = Buffer.alloc(24); trex.writeUInt32BE(1, 4); trex.writeUInt32BE(1, 8); trex.writeUInt32BE(3000, 12); trex.writeUInt32BE(0x01010000, 20)
  const moov = box('moov', box('trak', box('tkhd', tkhd), box('mdia', box('mdhd', mdhd), box('hdlr', hdlr))), box('mvex', box('trex', trex)))
  return Buffer.concat([ftyp, moov])
}

function makeSyntheticPart(tfdt: number, keyframe: boolean, frameCount = 15, payloadBytes = 128): Buffer {
  const tfhd = Buffer.alloc(8)
  tfhd[1] = 0x02 // default-base-is-moof
  tfhd.writeUInt32BE(1, 4)
  const tfdtBuf = Buffer.alloc(12)
  tfdtBuf[0] = 1
  tfdtBuf.writeBigUInt64BE(BigInt(tfdt), 4)
  const trunFlags = 0x000105 // data_offset + first_sample_flags + sample_duration
  const trun = Buffer.alloc(16 + frameCount * 4)
  trun[0] = 1
  trun[1] = (trunFlags >> 16) & 0xff
  trun[2] = (trunFlags >> 8) & 0xff
  trun[3] = trunFlags & 0xff
  trun.writeUInt32BE(frameCount, 4)
  trun.writeUInt32BE(keyframe ? 0x02000000 : 0x01010000, 12)
  for (let i = 0; i < frameCount; i++) trun.writeUInt32BE(3000, 16 + i * 4)
  const moof = box('moof', box('traf', box('tfhd', tfhd), box('tfdt', tfdtBuf), box('trun', trun)))
  const mdat = box('mdat', Buffer.alloc(payloadBytes, keyframe ? 0x11 : 0x22))
  return Buffer.concat([moof, mdat])
}

function fakeFfmpegChild(): { child: BufferChild; stdout: PassThrough; stderr: PassThrough; close: (code?: number) => void } {
  const emitter = new EventEmitter()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const stdin = new PassThrough()
  const child = Object.assign(emitter, {
    pid: 42424,
    stdin,
    stdout,
    stderr,
    kill: vi.fn(() => {
      stdout.end()
      stderr.end()
      emitter.emit('close', 0, null)
      return true
    }),
  })
  return {
    child: child as unknown as BufferChild,
    stdout,
    stderr,
    close: (code = 0) => {
      stdout.end()
      stderr.end()
      emitter.emit('close', code, null)
    },
  }
}

describe('BufferRoute LL-HLS blocking reload & part serving', () => {
  it('enforces strict query allowlist, wakes blocking reload on part arrival, caps waiters, and drains cleanly on deactivation', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'fy1-llroute-'))
    tempDirs.push(root)
    const sessionRoot = path.join(root, 'session-1')
    const dir = path.join(sessionRoot, 'official', 'gen-1')
    await mkdir(dir, { recursive: true })
    await writeFile(path.join(dir, 'segment_0_000000001.m4s'), Buffer.from('AAAA_PART0_BBBB_PART1_'))

    const route = new BufferRoute('session-1', sessionRoot, undefined, root, {
      blockingReloadTimeoutMs: 2_000,
      maxBlockingWaitersPerRole: 3,
    })
    const url = route.activate('official', 'gen-1', dir)
    const base = url.slice(0, -'index.m3u8'.length)

    // Non-LL-HLS playlist rejects _HLS_msn with 400; invalid query params get 403
    route.setPlaylist('official', 'gen-1', '#EXTM3U\n')
    expect((await route.handle(new Request(`${url}?_HLS_msn=1&_HLS_part=0`))).status).toBe(400)
    for (const bad of [
      `${url}?_HLS_part=0`,
      `${url}?_HLS_msn=1&_HLS_msn=2`,
      `${url}?_HLS_msn=-1`,
      `${url}?foo=bar`,
      `${base}segment_0_000000001.m4s?_HLS_msn=1`,
    ]) {
      expect((await route.handle(new Request(bad))).status, bad).toBe(403)
    }

    // Activate LL-HLS state (sealed SN=1, open SN=2 with 1 part)
    route.setPlaylist('official', 'gen-1', '#EXTM3U\n#V1\n', {
      canBlockReload: true,
      lastSealedSn: 1,
      openSn: 2,
      openPartCount: 1,
    })

    // Far-future request rejected immediately without parking a waiter
    expect((await route.handle(new Request(`${url}?_HLS_msn=99&_HLS_part=0`))).status).toBe(400)
    expect((await route.handle(new Request(`${url}?_HLS_msn=2&_HLS_part=99`))).status).toBe(400)
    expect(route.activeWaiterCount('official')).toBe(0)

    // HEAD responds immediately without blocking
    const headRes = await route.handle(new Request(`${url}?_HLS_msn=2&_HLS_part=1`, { method: 'HEAD' }))
    expect(headRes.status).toBe(200)
    expect(route.activeWaiterCount('official')).toBe(0)

    // Already-satisfied request returns immediately
    const immediateRes = await route.handle(new Request(`${url}?_HLS_msn=2&_HLS_part=0`))
    expect(immediateRes.status).toBe(200)
    expect(await immediateRes.text()).toContain('#V1')

    // Pending blocking reload wakes immediately when part 1 arrives
    const pendingResPromise = route.handle(new Request(`${url}?_HLS_msn=2&_HLS_part=1`))
    expect(route.activeWaiterCount('official')).toBe(1)
    route.setPlaylist('official', 'gen-1', '#EXTM3U\n#V2_WITH_PART1\n', {
      canBlockReload: true,
      lastSealedSn: 1,
      openSn: 2,
      openPartCount: 2,
    })
    const wokenRes = await pendingResPromise
    expect(wokenRes.status).toBe(200)
    expect(await wokenRes.text()).toContain('#V2_WITH_PART1')
    expect(route.activeWaiterCount('official')).toBe(0)

    // Waiter cap evicts oldest when exceeding maxBlockingWaitersPerRole=3, and deactivate drains remaining to 0
    const p1 = route.handle(new Request(`${url}?_HLS_msn=2&_HLS_part=5`))
    const p2 = route.handle(new Request(`${url}?_HLS_msn=2&_HLS_part=6`))
    const p3 = route.handle(new Request(`${url}?_HLS_msn=2&_HLS_part=7`))
    const p4 = route.handle(new Request(`${url}?_HLS_msn=2&_HLS_part=8`))
    expect(route.activeWaiterCount('official')).toBe(3)
    expect((await p1).status).toBe(200)

    // Disk-slice fallback after RAM eviction for sealed part
    const part0Bytes = new TextEncoder().encode('AAAA_PART0_')
    route.setPart('official', 'gen-1', 'part_0_1_0.m4s', { segmentUri: 'segment_0_000000001.m4s', byteOffset: 0, byteLength: 11 }, part0Bytes)
    route.evictSegment('official', 'gen-1', 'part_0_1_0.m4s')
    const diskPart = await route.handle(new Request(`${base}part_0_1_0.m4s`))
    expect(diskPart.status).toBe(200)
    expect(await diskPart.text()).toBe('AAAA_PART0_')
    const rangedPart = await route.handle(new Request(`${base}part_0_1_0.m4s`, { headers: { range: 'bytes=5-9' } }))
    expect(rangedPart.status).toBe(206)
    expect(await rangedPart.text()).toBe('PART0')

    route.deactivate('official')
    expect(route.activeWaiterCount('official')).toBe(0)
    const drained = await Promise.all([p2, p3, p4])
    expect(drained.every(r => r.status === 404)).toBe(true)
  })

  it('never evicts published unsealed parts over 32 MiB before GOP seal, then trims back and falls back to disk after bindSealedParts', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'fy1-llpin-'))
    tempDirs.push(root)
    const sessionRoot = path.join(root, 'session-1')
    const dir = path.join(sessionRoot, 'official', 'gen-1')
    await mkdir(dir, { recursive: true })

    const route = new BufferRoute('session-1', sessionRoot, undefined, root)
    const url = route.activate('official', 'gen-1', dir)
    const base = url.slice(0, -'index.m3u8'.length)

    // Register 9 x 4 MiB (= 36 MiB > 32 MiB) unsealed parts with no segmentUri yet
    const chunkSize = 4 * 1024 * 1024
    const partNames: string[] = []
    for (let i = 0; i < 9; i++) {
      const name = `part_0_2_${i}.m4s`
      partNames.push(name)
      const bytes = new Uint8Array(new ArrayBuffer(chunkSize))
      bytes[0] = i + 1
      bytes[chunkSize - 1] = i + 11
      route.setPart('official', 'gen-1', name, { byteOffset: i * chunkSize, byteLength: chunkSize }, bytes)
    }

    // Part 0 and Part 8 MUST BOTH still return 200 (never 404 while unsealed!)
    const firstBefore = await route.handle(new Request(`${base}part_0_2_0.m4s`))
    expect(firstBefore.status).toBe(200)
    const firstBuf = new Uint8Array(await firstBefore.arrayBuffer())
    expect(firstBuf.byteLength).toBe(chunkSize)
    expect(firstBuf[0]).toBe(1)

    const lastBefore = await route.handle(new Request(`${base}part_0_2_8.m4s`))
    expect(lastBefore.status).toBe(200)

    // Now write a sealed segment backing file on disk and bindSealedParts -> RAM trims <= 32 MiB,
    // and evicted part 0 serves seamlessly via verified disk slice!
    const sealedFile = Buffer.alloc(chunkSize)
    sealedFile[0] = 0x55
    await writeFile(path.join(dir, 'segment_0_000000002.m4s'), sealedFile)
    route.bindSealedParts('official', 'gen-1', 'segment_0_000000002.m4s', partNames)

    // Verify part 0 was evicted from RAM by observing disk byte 0x55 instead of old RAM byte 1
    const firstAfter = await route.handle(new Request(`${base}part_0_2_0.m4s`, { headers: { range: 'bytes=0-3' } }))
    expect(firstAfter.status).toBe(206)
    const sliced = new Uint8Array(await firstAfter.arrayBuffer())
    expect(sliced[0]).toBe(0x55)
  })
})

describe('BufferManager experimental LL-HLS pipeline', () => {
  it('builds continuous CMAF pipe args in LL-HLS mode and preserves legacy HLS args by default', () => {
    const baseInput = { url: 'https://live.example.com/stream.flv', inputContainer: 'flv' as const }
    const legacy = buildFfmpegArgs(baseInput, '/tmp/buf', 0, 'pipe:3', false, true, false)
    expect(legacy).toContain('-progress')
    expect(legacy).toContain('-hls_time')

    const ll = buildFfmpegArgs(baseInput, '/tmp/buf', 0, 'pipe:3', true, true, true)
    expect(ll).not.toContain('-progress')
    expect(ll).toContain('mp4')
    expect(ll).toContain('cmaf+frag_keyframe+delay_moov+default_base_moof+skip_trailer')
    expect(ll).toContain('-frag_duration')
    expect(ll).toContain('500000')
    expect(ll.at(-1)).toBe('pipe:1')
  })

  it('withholds all parts until first full segment seals & authorizes, publishes SN>=1 LL-HLS playlist, and wakes blocking reload on real-time parts', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'fy1-llbuf-'))
    tempDirs.push(root)
    const spawned: Array<{ args: string[]; child: ReturnType<typeof fakeFfmpegChild> }> = []
    const publishedCalls: Array<{ url: string; generation: string; lowLatency?: boolean }> = []
    const states: BufferState[] = []

    const manager = new BufferManager({
      userDataDir: root,
      ffmpegPath: async () => 'ffmpeg',
      readySeconds: 1.5,
      pollIntervalMs: 500,
      spawn: (_tool, args) => {
        const fake = fakeFfmpegChild()
        spawned.push({ args, child: fake })
        return fake.child
      },
      killTree: async child => { child.kill() },
    })
    manager.subscribe(s => { if (s.role === 'official') states.push(s) })

    const { url } = await manager.start('official', async () => ({
      url: 'https://live.example.com/stream.flv',
      inputContainer: 'flv',
      network: {
        media: { ...DEFAULT_MEDIA_NETWORK, lowLatencyLocalBuffer: true },
        policy: {} as never,
      } as never,
      onRunPublished: info => { publishedCalls.push(info) },
    }))

    await vi.waitFor(() => expect(spawned).toHaveLength(1))
    expect(spawned[0]!.args).toContain('cmaf+frag_keyframe+delay_moov+default_base_moof+skip_trailer')

    const { stdout } = spawned[0]!.child
    // Send init + 3 parts of GOP 1 (1.5s total) -> GOP 1 NOT sealed yet, so zero parts published
    stdout.write(makeSyntheticInit())
    stdout.write(makeSyntheticPart(0, true, 15))
    stdout.write(makeSyntheticPart(45_000, false, 15))
    stdout.write(makeSyntheticPart(90_000, false, 15))
    await new Promise(r => setTimeout(r, 80))
    expect(publishedCalls).toHaveLength(0)
    expect(manager.snapshot('official')?.segments).toHaveLength(0)

    // Send keyframe for GOP 2 -> seals GOP 1 (SN=1, 1.5s) and publishes part 0 of SN=2!
    stdout.write(makeSyntheticPart(135_000, true, 15))
    await vi.waitFor(() => expect(publishedCalls).toHaveLength(1))
    expect(publishedCalls[0]!.lowLatency).toBe(true)

    await vi.waitFor(async () => {
      const plRes = await manager.handle(new Request(url))
      expect(plRes.status).toBe(200)
      const plText = await plRes.text()
      expect(plText).toContain('#EXT-X-VERSION:7')
      expect(plText).toContain('#EXT-X-MEDIA-SEQUENCE:1')
      expect(plText).toContain('#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES,PART-HOLD-BACK=')
      expect(plText).toContain('#EXT-X-PART:DURATION=0.500000,URI="part_0_1_0.m4s",INDEPENDENT=YES')
      expect(plText).toContain('#EXTINF:1.500000,\nsegment_0_000000001.m4s')
      expect(plText).toContain('#EXT-X-PART:DURATION=0.500000,URI="part_0_2_0.m4s",INDEPENDENT=YES')
      expect(plText).toContain('#EXT-X-PRELOAD-HINT:TYPE=PART,URI="part_0_2_1.m4s"')
    })

    // Blocking reload waits for SN=2 part 1 and wakes immediately when part 1 arrives BEFORE SN=2 seals
    const blocked = manager.handle(new Request(`${url}?_HLS_msn=2&_HLS_part=1`))
    await vi.waitFor(() => expect(manager.activeWaiterCount('official')).toBe(1))
    stdout.write(makeSyntheticPart(180_000, false, 15))
    const nextPl = await blocked
    expect(nextPl.status).toBe(200)
    const nextPlText = await nextPl.text()
    expect(nextPlText).toContain('part_0_2_1.m4s')
    expect(manager.snapshot('official')?.segments.map(s => s.sequence)).toEqual([1])
    expect(manager.snapshot('official')?.nextSequence).toBe(2)

    // Part URI is readable immediately
    const partUrl = url.replace('index.m3u8', 'part_0_2_1.m4s')
    const partRes = await manager.handle(new Request(partUrl))
    expect(partRes.status).toBe(200)
    expect((await partRes.arrayBuffer()).byteLength).toBeGreaterThan(128)
    expect(states.some(s => s.state === 'ready' && s.lowLatency === true)).toBe(true)

    await manager.dispose()
    expect(manager.activeWaiterCount('official')).toBe(0)
  })

  it('never leaks parts or init when canPublishRun rejects cold-start publication', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'fy1-llrej-'))
    tempDirs.push(root)
    const spawned: Array<ReturnType<typeof fakeFfmpegChild>> = []
    const manager = new BufferManager({
      userDataDir: root,
      ffmpegPath: async () => 'ffmpeg',
      spawn: () => {
        const fake = fakeFfmpegChild()
        spawned.push(fake)
        return fake.child
      },
      killTree: async child => { child.kill() },
    })
    const { url } = await manager.start('official', async () => ({
      url: 'https://live.example.com/stream.flv',
      inputContainer: 'flv',
      lowLatency: true,
      canPublishRun: () => false,
    }))
    await vi.waitFor(() => expect(spawned).toHaveLength(1))
    spawned[0]!.stdout.write(makeSyntheticInit())
    spawned[0]!.stdout.write(makeSyntheticPart(0, true, 15))
    spawned[0]!.stdout.write(makeSyntheticPart(45_000, true, 15))
    await new Promise(r => setTimeout(r, 120))

    expect((await manager.handle(new Request(url.replace('index.m3u8', 'part_0_1_0.m4s')))).status).toBe(404)
    expect((await manager.handle(new Request(url.replace('index.m3u8', 'init_0.mp4')))).status).toBe(404)
    expect(manager.snapshot('official')?.segments).toHaveLength(0)
    await manager.dispose()
  })

  it('falls back automatically to legacy HLS before first segment on LL-HLS framing error', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'fy1-llfb-'))
    tempDirs.push(root)
    const spawnArgs: string[][] = []
    const children: Array<ReturnType<typeof fakeFfmpegChild>> = []
    const manager = new BufferManager({
      userDataDir: root,
      ffmpegPath: async () => 'ffmpeg',
      backoffMs: [10],
      spawn: (_tool, args) => {
        const fake = fakeFfmpegChild()
        spawnArgs.push(args)
        children.push(fake)
        return fake.child
      },
      killTree: async child => { child.kill() },
    })

    await manager.start('official', async () => ({
      url: 'https://live.example.com/stream.flv',
      inputContainer: 'flv',
      network: {
        media: { ...DEFAULT_MEDIA_NETWORK, lowLatencyLocalBuffer: true },
        policy: {} as never,
      } as never,
    }))

    await vi.waitFor(() => expect(spawnArgs).toHaveLength(1))
    expect(spawnArgs[0]).toContain('cmaf+frag_keyframe+delay_moov+default_base_moof+skip_trailer')

    // Feed invalid non-MP4 bytes -> segmenter error triggers immediate fallback to legacy HLS
    children[0]!.stdout.write(Buffer.from('\x00\x00\x00\x10\x01\x02\x03\x04invalid'))
    await vi.waitFor(() => expect(spawnArgs).toHaveLength(2))
    expect(spawnArgs[1]).toContain('-hls_time')
    expect(spawnArgs[1]).not.toContain('cmaf+frag_keyframe+delay_moov+default_base_moof+skip_trailer')
    expect(manager.stateOf('official')?.lowLatencyStatus).toBe('fallback')

    await manager.dispose()
  })

  it('enables LL-HLS with hvc1 for continuous HEVC+AAC FLV while keeping AV1/VP9/E-AC-3/gateway HLS on legacy HLS', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'fy1-llgate-'))
    tempDirs.push(root)
    const spawnArgs: string[][] = []
    const manager = new BufferManager({
      userDataDir: root,
      ffmpegPath: async () => 'ffmpeg',
      spawn: (_tool, args) => {
        spawnArgs.push(args)
        return fakeFfmpegChild().child
      },
      killTree: async child => { child.kill() },
    })

    // Continuous HEVC+AAC FLV activates LL-HLS with -tag:v hvc1 and no aac_adtstoasc
    await manager.start('official', async () => ({
      url: 'https://live.example.com/hevc.flv',
      inputContainer: 'flv',
      videoCodec: 'hevc',
      network: {
        media: { ...DEFAULT_MEDIA_NETWORK, lowLatencyLocalBuffer: true },
        policy: {} as never,
      } as never,
    }))
    await vi.waitFor(() => expect(spawnArgs).toHaveLength(1))
    expect(spawnArgs[0]).toContain('cmaf+frag_keyframe+delay_moov+default_base_moof+skip_trailer')
    expect(spawnArgs[0]).toContain('-tag:v')
    expect(spawnArgs[0]).toContain('hvc1')
    expect(spawnArgs[0]).not.toContain('aac_adtstoasc')

    // AV1 and E-AC-3 stay on legacy HLS during Phase 1 rollout
    await manager.start('commentary', async () => ({
      url: 'https://live.example.com/hevc-dolby.flv',
      inputContainer: 'flv',
      videoCodec: 'hevc',
      audioCodec: 'eac3',
      network: {
        media: { ...DEFAULT_MEDIA_NETWORK, lowLatencyLocalBuffer: true },
        policy: {} as never,
      } as never,
    }))
    await vi.waitFor(() => expect(spawnArgs).toHaveLength(2))
    expect(spawnArgs[1]).toContain('-hls_time')
    expect(spawnArgs[1]).not.toContain('cmaf+frag_keyframe+delay_moov+default_base_moof+skip_trailer')
    expect(manager.stateOf('commentary')?.lowLatencyStatus).toBe('unsupported-codec')
    await manager.dispose()
  })

  it('activates LL-HLS automatically when lowLatencyByDefault is true without network flag, while excluding .m3u8/gateway/adaptive/unsupported codecs', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'fy1-lldefault-'))
    tempDirs.push(root)
    const spawnArgs: string[][] = []
    const children: Array<ReturnType<typeof fakeFfmpegChild>> = []
    const manager = new BufferManager({
      userDataDir: root,
      lowLatencyByDefault: true,
      ffmpegPath: async () => 'ffmpeg',
      spawn: (_tool, args) => {
        const fake = fakeFfmpegChild()
        spawnArgs.push(args)
        children.push(fake)
        return fake.child
      },
      killTree: async child => { child.kill() },
    })

    // Continuous FLV (H.264/HEVC) activates LL-HLS automatically with default network options (no lowLatencyLocalBuffer flag)
    await manager.start('official', async () => ({
      url: 'https://live.example.com/stream.flv',
      inputContainer: 'flv',
      network: { media: { ...DEFAULT_MEDIA_NETWORK }, policy: {} as never } as never,
    }))
    await vi.waitFor(() => expect(spawnArgs).toHaveLength(1))
    expect(spawnArgs[0]).toContain('cmaf+frag_keyframe+delay_moov+default_base_moof+skip_trailer')
    // Active status publishes once the first full GOP seals
    children[0]!.stdout.write(makeSyntheticInit())
    children[0]!.stdout.write(makeSyntheticPart(0, true, 15))
    children[0]!.stdout.write(makeSyntheticPart(45_000, true, 15))
    await vi.waitFor(() => expect(manager.stateOf('official')?.lowLatencyStatus).toBe('active'))

    // HLS playlist URL (.m3u8) stays on legacy HLS even without gatewayHls flag
    await manager.start('commentary', async () => ({
      url: 'https://live.example.com/live/index.m3u8?token=abc',
      network: { media: { ...DEFAULT_MEDIA_NETWORK }, policy: {} as never } as never,
    }))
    await vi.waitFor(() => expect(spawnArgs).toHaveLength(2))
    expect(spawnArgs[1]).toContain('-hls_time')
    expect(spawnArgs[1]).not.toContain('cmaf+frag_keyframe+delay_moov+default_base_moof+skip_trailer')
    expect(manager.stateOf('commentary')?.lowLatencyStatus).toBe('unsupported-input')

    // HEVC FLV activates LL-HLS with hvc1 automatically
    await manager.start('official', async () => ({
      url: 'https://live.example.com/hevc.flv',
      inputContainer: 'flv',
      videoCodec: 'hevc',
    }))
    await vi.waitFor(() => expect(spawnArgs).toHaveLength(3))
    expect(spawnArgs[2]).toContain('cmaf+frag_keyframe+delay_moov+default_base_moof+skip_trailer')
    expect(spawnArgs[2]).toContain('hvc1')

    // AV1 stays on legacy HLS
    await manager.start('commentary', async () => ({
      url: 'https://live.example.com/av1.flv',
      inputContainer: 'flv',
      videoCodec: 'av1',
    }))
    await vi.waitFor(() => expect(spawnArgs).toHaveLength(4))
    expect(spawnArgs[3]).toContain('-hls_time')
    expect(manager.stateOf('commentary')?.lowLatencyStatus).toBe('unsupported-codec')

    // Extensionless URL flagged as hlsInput stays on legacy HLS
    await manager.start('official', async () => ({
      url: 'https://live.example.com/channel/stream',
      hlsInput: true,
    }))
    await vi.waitFor(() => expect(spawnArgs).toHaveLength(5))
    expect(spawnArgs[4]).toContain('-hls_time')
    expect(manager.stateOf('official')?.lowLatencyStatus).toBe('unsupported-input')

    await manager.dispose()
  })

  it('preserves AV1/VP9 codec hint during RTMP createOutput so LL-HLS is not erroneously enabled', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'fy1-llrtmp-'))
    tempDirs.push(root)
    const spawnArgs: string[][] = []
    const manager = new BufferManager({
      userDataDir: root,
      lowLatencyByDefault: true,
      ffmpegPath: async () => 'ffmpeg',
      spawn: (_tool, args) => {
        spawnArgs.push(args)
        return fakeFfmpegChild().child
      },
      pullRtmp: async (_source, options) => {
        const pipe = options.createOutput?.({ hasVideo: true, hasAudio: true, videoCodec: 'other' })
        pipe?.end()
        return { kind: 'ended' }
      },
      killTree: async child => { child.kill() },
    })

    await manager.start('official', async () => ({
      url: 'rtmp://live.example.com/app/stream',
      rtmp: { url: 'rtmp://live.example.com/app/stream' },
      videoCodec: 'av1',
    }))
    await vi.waitFor(() => expect(spawnArgs).toHaveLength(1))
    expect(spawnArgs[0]).toContain('-hls_time')
    expect(spawnArgs[0]).not.toContain('cmaf+frag_keyframe+delay_moov+default_base_moof+skip_trailer')
    expect(manager.stateOf('official')?.lowLatencyStatus).toBe('unsupported-codec')
    await manager.dispose()
  })

  it('clears session.lowLatency and emits lowLatency:false when transitioning from LL-HLS to legacy HLS so subsequent reconnects preserve DVR', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'fy1-lltrans-'))
    tempDirs.push(root)
    const children: Array<{ args: string[]; child: ReturnType<typeof fakeFfmpegChild> }> = []
    const publishedCalls: Array<{ url: string; generation: string; containerRotated: boolean; lowLatency?: boolean }> = []
    let resolveCount = 0

    const manager = new BufferManager({
      userDataDir: root,
      ffmpegPath: async () => 'ffmpeg',
      backoffMs: [10, 10, 10],
      pollIntervalMs: 30,
      spawn: (_tool, args) => {
        const fake = fakeFfmpegChild()
        children.push({ args, child: fake })
        return fake.child
      },
      killTree: async child => { child.kill() },
    })

    await manager.start('official', async () => {
      resolveCount++
      return {
        url: 'https://live.example.com/stream.flv',
        inputContainer: 'flv',
        // Run 1 is H.264 LL-HLS; Run 2 & Run 3 switch to AV1 legacy fMP4 HLS
        ...(resolveCount >= 2 ? { videoCodec: 'av1' as const } : {}),
        network: {
          media: { ...DEFAULT_MEDIA_NETWORK, lowLatencyLocalBuffer: true },
          policy: {} as never,
        } as never,
        onRunPublished: info => { publishedCalls.push(info) },
      }
    })

    // Run 1: publish LL-HLS segment SN=1
    await vi.waitFor(() => expect(children).toHaveLength(1))
    children[0]!.child.stdout.write(makeSyntheticInit())
    children[0]!.child.stdout.write(makeSyntheticPart(0, true, 15))
    children[0]!.child.stdout.write(makeSyntheticPart(45_000, true, 15))
    await vi.waitFor(() => expect(publishedCalls).toHaveLength(1))
    expect(publishedCalls[0]!.lowLatency).toBe(true)
    await vi.waitFor(() => expect(manager.stateOf('official')?.lowLatency).toBe(true))
    const llGeneration = publishedCalls[0]!.generation

    // Disconnect Run 1 -> Run 2 launches as HEVC legacy fMP4 HLS in an isolated generation directory
    children[0]!.child.close(1)
    await vi.waitFor(() => expect(children).toHaveLength(2))
    children[1]!.child.stdout.write('frame=30\nprogress=continue\n')
    const run2PlaylistPath = children[1]!.args.at(-1)!
    const run2Dir = path.dirname(run2PlaylistPath)
    await writeFile(path.join(run2Dir, 'init_1.mp4'), makeSyntheticInit())
    await writeFile(path.join(run2Dir, 'segment_1_000000000.m4s'), makeSyntheticPart(0, true, 15))
    await writeFile(run2PlaylistPath, [
      '#EXTM3U',
      '#EXT-X-VERSION:7',
      '#EXT-X-TARGETDURATION:2',
      '#EXT-X-MEDIA-SEQUENCE:0',
      '#EXT-X-MAP:URI="init_1.mp4"',
      '#EXTINF:2.000000,',
      'segment_1_000000000.m4s',
    ].join('\n') + '\n')

    await vi.waitFor(() => expect(publishedCalls).toHaveLength(2))
    expect(publishedCalls[1]!.lowLatency).toBe(false)
    expect(publishedCalls[1]!.generation).not.toBe(llGeneration)
    await vi.waitFor(() => expect(manager.stateOf('official')?.lowLatency).toBeUndefined())
    const legacyGeneration = publishedCalls[1]!.generation

    // Disconnect Run 2 -> Run 3 stays legacy HEVC fMP4 HLS and MUST keep the SAME generation & DVR history!
    children[1]!.child.close(1)
    await vi.waitFor(() => expect(children).toHaveLength(3))
    children[2]!.child.stdout.write('frame=30\nprogress=continue\n')
    const run3PlaylistPath = children[2]!.args.at(-1)!
    const run3Dir = path.dirname(run3PlaylistPath)
    expect(run3Dir).toBe(run2Dir)
    await writeFile(path.join(run3Dir, 'init_2.mp4'), makeSyntheticInit())
    await writeFile(path.join(run3Dir, 'segment_2_000000000.m4s'), makeSyntheticPart(45_000, true, 15))
    await writeFile(run3PlaylistPath, [
      '#EXTM3U',
      '#EXT-X-VERSION:7',
      '#EXT-X-TARGETDURATION:2',
      '#EXT-X-MEDIA-SEQUENCE:0',
      '#EXT-X-MAP:URI="init_2.mp4"',
      '#EXTINF:2.000000,',
      'segment_2_000000000.m4s',
    ].join('\n') + '\n')

    await vi.waitFor(() => expect(publishedCalls).toHaveLength(3))
    expect(publishedCalls[2]!.lowLatency).toBe(false)
    expect(publishedCalls[2]!.generation).toBe(legacyGeneration)
    expect(publishedCalls[2]!.containerRotated).toBe(false)
    expect(manager.snapshot('official')?.segments).toHaveLength(2)

    await manager.dispose()
  })

  it('preserves pre-publish LL-HLS fallback on disk-write stall, blocks late sealed publish after finishRun, and uses unique staged playlist temp filenames', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'fy1-ll-r2-'))
    tempDirs.push(root)
    const spawnArgs: string[][] = []
    const children: Array<ReturnType<typeof fakeFfmpegChild>> = []
    let fakeNow = 1_000
    const timers = new Map<number, { at: number; cb: () => void }>()
    let nextTimerId = 0
    const clock = {
      now: () => fakeNow,
      setTimeout: (cb: () => void, ms: number) => {
        const id = ++nextTimerId
        timers.set(id, { at: fakeNow + ms, cb })
        return id
      },
      clearTimeout: (handle: unknown) => { timers.delete(handle as number) },
    }
    const advanceClock = async (ms: number) => {
      const target = fakeNow + ms
      for (;;) {
        const next = [...timers.entries()].sort((a, b) => a[1].at - b[1].at).find(([, t]) => t.at <= target)
        if (!next) break
        fakeNow = next[1].at
        timers.delete(next[0])
        next[1].cb()
        for (let i = 0; i < 10; i++) await new Promise<void>(r => setImmediate(r))
      }
      fakeNow = target
      for (let i = 0; i < 10; i++) await new Promise<void>(r => setImmediate(r))
    }

    const manager = new BufferManager({
      userDataDir: root,
      ffmpegPath: async () => 'ffmpeg',
      clock,
      pollIntervalMs: 100,
      stallTimeoutMs: 500,
      backoffMs: [10],
      spawn: (_tool, args) => {
        const fake = fakeFfmpegChild()
        spawnArgs.push(args)
        children.push(fake)
        return fake.child
      },
      killTree: async child => { child.kill() },
    })

    await manager.start('official', async () => ({
      url: 'https://live.example.com/stream.flv',
      inputContainer: 'flv',
      network: {
        media: { ...DEFAULT_MEDIA_NETWORK, lowLatencyLocalBuffer: true },
        policy: {} as never,
      } as never,
    }))
    await vi.waitFor(() => expect(spawnArgs).toHaveLength(1))
    expect(spawnArgs[0]).toContain('cmaf+frag_keyframe+delay_moov+default_base_moof+skip_trailer')

    const internal = manager as unknown as {
      roles: Map<string, {
        directory: string
        segments: unknown[]
        run?: {
          backpressured?: boolean
          backpressureSince?: number
          lastDiskWriteProgress?: number
          llhlsFinalized?: boolean
          publishRejected?: boolean
          hasVideo?: boolean
        }
      }>
      stagePlaylistContent: (session: unknown, dir: string, content: string) => Promise<{ content: string; temporary: string } | undefined>
      handleLlhlsSealedSegment: (session: unknown, run: unknown, sealed: unknown) => Promise<void>
    }
    const session = internal.roles.get('official')!
    const run0 = session.run!

    // 1. Unique staged playlist temp filenames: consecutive calls never collide on fixed index.m3u8.tmp.
    const stagedA = await internal.stagePlaylistContent(session, session.directory, '#EXTM3U\n#A\n')
    const stagedB = await internal.stagePlaylistContent(session, session.directory, '#EXTM3U\n#B\n')
    expect(stagedA?.temporary).toBeDefined()
    expect(stagedB?.temporary).toBeDefined()
    expect(stagedA!.temporary).not.toBe(stagedB!.temporary)
    expect(path.basename(stagedA!.temporary)).toMatch(/^index\.[0-9a-f-]+\.m3u8\.tmp$/)
    expect(path.basename(stagedB!.temporary)).toMatch(/^index\.[0-9a-f-]+\.m3u8\.tmp$/)
    await rm(stagedA!.temporary, { force: true })
    await rm(stagedB!.temporary, { force: true })

    // 2. Simulate pre-publish LL-HLS disk-write stall -> must set llhlsFinalized (NOT publishRejected)
    // and fall back cleanly to legacy HLS instead of being treated as publish-rejected.
    run0.backpressured = true
    run0.backpressureSince = fakeNow
    run0.lastDiskWriteProgress = fakeNow
    // DEFAULT_MEDIA_NETWORK has stallTimeoutMs=0 -> pre-segment budget is stallTimeoutMs * 2 (1000ms).
    await advanceClock(1_100)
    // Flush the fallback relaunch timer scheduled on the fake clock after finishRun completes its fs cleanup.
    await vi.waitFor(() => expect(run0.llhlsFinalized).toBe(true))
    await vi.waitFor(() => expect(timers.size).toBeGreaterThan(0))
    await advanceClock(20)
    await vi.waitFor(() => expect(spawnArgs).toHaveLength(2))
    expect(run0.publishRejected).toBeFalsy()
    expect(spawnArgs[1]).toContain('-hls_time')
    expect(manager.stateOf('official')?.lowLatencyStatus).toBe('fallback')

    // 3. A late sealed segment callback targeting finalized run0 cannot publish segments.
    const segmentsBefore = session.segments.length
    run0.hasVideo = true
    await internal.handleLlhlsSealedSegment(session, run0, {
      sequence: 1,
      uri: 'segment_0_000000001.m4s',
      init: 'init_0.mp4',
      duration: 2,
      parts: [],
    })
    expect(session.segments).toHaveLength(segmentsBefore)

    await manager.dispose()
  })

  it('does not fail an active successor run when a stale poll evictDiscarded rejects after supersession', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'fy1-ll-evict-'))
    tempDirs.push(root)
    const children: Array<ReturnType<typeof fakeFfmpegChild>> = []
    const manager = new BufferManager({
      userDataDir: root,
      ffmpegPath: async () => 'ffmpeg',
      pollIntervalMs: 25,
      backoffMs: [10],
      maxReconnects: 2,
      spawn: () => {
        const fake = fakeFfmpegChild()
        children.push(fake)
        return fake.child
      },
      killTree: async child => { child.kill() },
    })

    let evictStarted!: () => void
    const evictStartedPromise = new Promise<void>(resolve => { evictStarted = resolve })
    let rejectStaleEvict!: (err: Error) => void
    const internal = manager as unknown as { evictDiscarded: (session: unknown) => Promise<void> }
    const origEvict = internal.evictDiscarded.bind(manager)
    let intercepted = false
    internal.evictDiscarded = (session: unknown) => {
      if (!intercepted) {
        intercepted = true
        evictStarted()
        return new Promise<void>((_resolve, reject) => { rejectStaleEvict = reject })
      }
      return origEvict(session)
    }

    await manager.start('official', async () => ({
      url: 'https://live.example.com/stream.flv',
      inputContainer: 'flv',
      network: {
        media: { ...DEFAULT_MEDIA_NETWORK, lowLatencyLocalBuffer: true },
        policy: {} as never,
      } as never,
    }))
    await vi.waitFor(() => expect(children).toHaveLength(1))
    await evictStartedPromise

    // Supersede run 0 with run 1 while run 0's poll is still awaiting evictDiscarded.
    children[0]!.close(1)
    await vi.waitFor(() => expect(children).toHaveLength(2))
    expect(manager.stateOf('official')?.state).not.toBe('failed')

    // Reject run 0's stale evictDiscarded with EIO -> must NOT fail active run 1!
    rejectStaleEvict(Object.assign(new Error('stale EIO'), { code: 'EIO' }))
    await new Promise(resolve => setTimeout(resolve, 60))
    expect(manager.stateOf('official')?.state).not.toBe('failed')
    expect(children[1]!.child.kill).not.toHaveBeenCalled()

    await manager.dispose()
  })

  it('revokes late LL-HLS segment publication when killTree rejects during finishRun and fails the session', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'fy1-ll-killfail-'))
    tempDirs.push(root)
    const children: Array<ReturnType<typeof fakeFfmpegChild>> = []
    let failNextKill = true
    const manager = new BufferManager({
      userDataDir: root,
      ffmpegPath: async () => 'ffmpeg',
      stallTimeoutMs: 60_000,
      spawn: () => {
        const fake = fakeFfmpegChild()
        children.push(fake)
        return fake.child
      },
      killTree: async child => {
        if (failNextKill) {
          failNextKill = false
          throw new Error('kill failed')
        }
        child.kill()
      },
    })

    await manager.start('official', async () => ({
      url: 'https://live.example.com/stream.flv',
      inputContainer: 'flv',
      network: {
        media: { ...DEFAULT_MEDIA_NETWORK, lowLatencyLocalBuffer: true },
        policy: {} as never,
      } as never,
    }))
    await vi.waitFor(() => expect(children).toHaveLength(1))

    const internal = manager as unknown as {
      roles: Map<string, {
        directory: string
        segments: unknown[]
        run?: { llhlsFinalized?: boolean; hasVideo?: boolean }
      }>
      stagePlaylistContent: (session: unknown, dir: string, content: string) => Promise<{ content: string; temporary: string } | undefined>
      handleLlhlsSealedSegment: (session: unknown, run: unknown, sealed: unknown) => Promise<void>
      finish: (session: unknown, run: unknown, reason: string) => Promise<void>
    }
    const session = internal.roles.get('official')!
    const run0 = session.run!
    run0.hasVideo = true

    // Pause an in-flight handleLlhlsSealedSegment right at stagePlaylistContent while finishRun's killTree rejects.
    const origStage = internal.stagePlaylistContent.bind(manager)
    let releaseStage!: () => void
    let stageEntered!: () => void
    const stageEnteredPromise = new Promise<void>(resolve => { stageEntered = resolve })
    internal.stagePlaylistContent = async (s, dir, content) => {
      const staged = await origStage(s, dir, content)
      stageEntered()
      await new Promise<void>(resolve => { releaseStage = resolve })
      return staged
    }

    const pendingPublish = internal.handleLlhlsSealedSegment(session, run0, {
      sequence: 1,
      uri: 'segment_0_000000001.m4s',
      init: 'init_0.mp4',
      duration: 2,
      parts: [],
    })
    await stageEnteredPromise

    // Trigger finishRun with rejecting killTree -> must fail session AND set run.llhlsFinalized = true.
    await internal.finish(session, run0, 'upstream-stalled')
    expect(manager.stateOf('official')?.state).toBe('failed')
    expect(run0.llhlsFinalized).toBe(true)

    // Now resume the pending sealed publish -> must NOT mutate segments or playlist on the failed session.
    releaseStage()
    await pendingPublish
    expect(session.segments).toHaveLength(0)

    await manager.dispose()
  })

  it('honors per-session retainSeconds and explicit lowLatency:false even when lowLatencyByDefault is enabled', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'fy1-ll-compact-'))
    tempDirs.push(root)
    const spawnArgs: string[][] = []
    const manager = new BufferManager({
      userDataDir: root,
      ffmpegPath: async () => 'ffmpeg',
      lowLatencyByDefault: true,
      retainSeconds: 180,
      spawn: (_tool, args) => {
        spawnArgs.push(args)
        return fakeFfmpegChild().child
      },
      killTree: async child => { child.kill() },
    })

    await manager.start(
      'official',
      async () => ({
        url: 'https://live.example.com/stream.flv',
        inputContainer: 'flv',
        lowLatency: false,
      }),
      { retainSeconds: 45 },
    )
    await vi.waitFor(() => expect(spawnArgs).toHaveLength(1))
    expect(spawnArgs[0]).toContain('-hls_time')
    expect(spawnArgs[0]).not.toContain('cmaf+frag_keyframe+delay_moov+default_base_moof+skip_trailer')

    const internal = manager as unknown as { roles: Map<string, { retention: number }> }
    expect(internal.roles.get('official')?.retention).toBe(45)

    await manager.dispose()
  })

  it('isolates and rotates LL-HLS generation directory on HEVC -> AVC video codec downgrade and retires the old directory', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'fy1-llhls-codec-rot-'))
    tempDirs.push(root)

    const children: Array<{ args: string[]; child: ReturnType<typeof fakeFfmpegChild> }> = []
    const publishedCalls: Array<{ url: string; generation: string; containerRotated: boolean; lowLatency?: boolean }> = []
    const resolveOptsSeen: Array<unknown> = []
    let resolveCount = 0

    const manager = new BufferManager({
      userDataDir: root,
      ffmpegPath: async () => 'ffmpeg',
      backoffMs: [10, 10, 10],
      pollIntervalMs: 30,
      deleteGraceMs: 0,
      spawn: (_tool, args) => {
        const fake = fakeFfmpegChild()
        children.push({ args, child: fake })
        return fake.child
      },
      killTree: async child => { child.kill() },
    })

    await manager.start('official', async (_hlsOnly, opts) => {
      resolveCount++
      resolveOptsSeen.push(opts)
      return {
        url: 'https://live.example.com/stream.flv',
        inputContainer: 'flv',
        // Run 1 is HEVC LL-HLS (4K); Run 2 downgrades to H.264 LL-HLS (2K) while staying lowLatency fMP4.
        ...(resolveCount === 1 ? { videoCodec: 'hevc' as const } : {}),
        readBytes: () => 1_213_569,
        network: {
          media: { ...DEFAULT_MEDIA_NETWORK, lowLatencyLocalBuffer: true },
          policy: {} as never,
        } as never,
        onRunPublished: info => { publishedCalls.push(info) },
      }
    })

    // Run 1: publish HEVC LL-HLS segment
    await vi.waitFor(() => expect(children).toHaveLength(1))
    children[0]!.child.stdout.write(makeSyntheticInit())
    children[0]!.child.stdout.write(makeSyntheticPart(0, true, 15))
    children[0]!.child.stdout.write(makeSyntheticPart(45_000, true, 15))
    await vi.waitFor(() => expect(publishedCalls).toHaveLength(1))
    const hevcGeneration = publishedCalls[0]!.generation
    const hevcUrl = publishedCalls[0]!.url
    const [, sid] = /\/buffer\/([^/]+)\/official\//.exec(hevcUrl)!
    const oldDir = path.join(root, 'buffer', sid!, 'official', hevcGeneration)

    // Close Run 1 immediately (before poll/stable) -> Run 2 receives lastRun.observedMedia=true and rotates directory!
    children[0]!.child.close(0)
    await vi.waitFor(() => expect(children).toHaveLength(2))
    expect(resolveOptsSeen[1]).toMatchObject({
      lastRun: { published: true, stable: false, observedMedia: true, reason: 'upstream-ended' },
    })

    children[1]!.child.stdout.write(makeSyntheticInit())
    children[1]!.child.stdout.write(makeSyntheticPart(0, true, 15))
    children[1]!.child.stdout.write(makeSyntheticPart(45_000, true, 15))
    await vi.waitFor(() => expect(publishedCalls).toHaveLength(2))
    expect(publishedCalls[1]!.lowLatency).toBe(true)
    expect(publishedCalls[1]!.containerRotated).toBe(true)
    expect(publishedCalls[1]!.generation).not.toBe(hevcGeneration)
    expect(publishedCalls[1]!.url).not.toBe(hevcUrl)
    expect(manager.snapshot('official')?.segments).toHaveLength(1)

    // Previous HEVC generation directory must be retired cleanly in the background.
    await vi.waitFor(async () => {
      const exists = await stat(oldDir).then(() => true, () => false)
      expect(exists).toBe(false)
    })

    await manager.dispose()
  })

  it('samples final readBytes on fast pre-poll EOF so lastRun.observedMedia is true', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'fy1-llhls-fast-eof-'))
    tempDirs.push(root)

    const resolveOptsSeen: Array<unknown> = []
    let bytesNow = 0
    let spawnCount = 0

    const manager = new BufferManager({
      userDataDir: root,
      ffmpegPath: async () => 'ffmpeg',
      backoffMs: [10, 10],
      pollIntervalMs: 5_000, // Deliberately long so Run 1 exits long before the first poll tick.
      deleteGraceMs: 0,
      spawn: () => {
        spawnCount++
        const fake = fakeFfmpegChild()
        if (spawnCount === 1) {
          setImmediate(() => {
            bytesNow = 1_213_569
            fake.close(0)
          })
        }
        return fake.child
      },
      killTree: async child => { child.kill() },
    })

    await manager.start('official', async (_hlsOnly, opts) => {
      resolveOptsSeen.push(opts)
      return {
        url: 'https://live.example.com/stream.flv',
        inputContainer: 'flv',
        readBytes: () => bytesNow,
        network: {
          media: { ...DEFAULT_MEDIA_NETWORK, lowLatencyLocalBuffer: true },
          policy: {} as never,
        } as never,
      }
    })

    await vi.waitFor(() => expect(resolveOptsSeen).toHaveLength(2))
    expect(resolveOptsSeen[1]).toMatchObject({
      lastRun: { published: false, stable: false, observedMedia: true, reason: 'upstream-ended' },
    })

    await manager.dispose()
  })

  it('remuxes real Enhanced FLV and CodecID-12 FLV HEVC+AAC streams into hvc1 init, sub-second parts, and GOP-sealed segments', async () => {
    const ffmpeg = await locateTool('ffmpeg').catch(() => null)
    let fixtureFfmpeg: string | null = null
    for (const candidate of [ffmpeg, 'ffmpeg']) {
      if (!candidate) continue
      try {
        const encoders = execFileSync(candidate, ['-hide_banner', '-encoders'], { windowsHide: true, encoding: 'utf8', timeout: 5_000 })
        if (encoders.includes('libx265')) { fixtureFfmpeg = candidate; break }
      } catch { /* try next candidate */ }
    }
    if (!ffmpeg || !fixtureFfmpeg) return

    const dir = await mkdtemp(path.join(os.tmpdir(), 'fy1-llhevc-real-'))
    tempDirs.push(dir)

    // Generate 5s 2s-GOP HEVC+AAC Enhanced FLV sample
    const eflv = path.join(dir, 'hevc_2s_gop.flv')
    execFileSync(fixtureFfmpeg, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30:duration=5',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=5',
      '-c:v', 'libx265', '-x265-params', 'log-level=error:keyint=60:min-keyint=60:scenecut=0',
      '-c:a', 'aac', '-b:a', '96k', '-f', 'flv', eflv,
    ], { cwd: dir, windowsHide: true, timeout: 25_000, stdio: 'pipe' })

    // Also build a legacy Chinese-platform CodecID-12 HEVC FLV variant from the same stream
    const toCodecId12Flv = (buf: Buffer) => {
      const out = [buf.subarray(0, 9), buf.subarray(9, 13)]
      let pos = 13
      while (pos + 11 <= buf.length) {
        const tagType = buf[pos]!
        const dataSize = (buf[pos + 1]! << 16) | (buf[pos + 2]! << 8) | buf[pos + 3]!
        const ts = buf.subarray(pos + 4, pos + 8)
        const streamId = buf.subarray(pos + 8, pos + 11)
        const body = buf.subarray(pos + 11, pos + 11 + dataSize)
        pos += 11 + dataSize + 4
        let next = body
        if (tagType === 9 && body.length >= 5 && (body[0]! & 0x80)) {
          const ft = (body[0]! >> 4) & 0x07
          const pt = body[0]! & 0x0f
          if (pt === 0) next = Buffer.concat([Buffer.from([(ft << 4) | 12, 0, 0, 0, 0]), body.subarray(5)])
          else if (pt === 1) next = Buffer.concat([Buffer.from([(ft << 4) | 12, 1]), body.subarray(5)])
          else if (pt === 3) next = Buffer.concat([Buffer.from([(ft << 4) | 12, 1, 0, 0, 0]), body.subarray(5)])
          else if (pt === 2) next = Buffer.from([(ft << 4) | 12, 2, 0, 0, 0])
        }
        const hdr = Buffer.alloc(11)
        hdr[0] = tagType
        hdr[1] = (next.length >> 16) & 0xff
        hdr[2] = (next.length >> 8) & 0xff
        hdr[3] = next.length & 0xff
        ts.copy(hdr, 4)
        streamId.copy(hdr, 8)
        const prev = Buffer.alloc(4)
        prev.writeUInt32BE(11 + next.length, 0)
        out.push(hdr, next, prev)
      }
      return Buffer.concat(out)
    }
    const c12flv = path.join(dir, 'hevc_c12.flv')
    await writeFile(c12flv, toCodecId12Flv(await readFile(eflv)))

    for (const [idx, flvPath] of [eflv, c12flv].entries()) {
      const outDir = path.join(dir, `out-${idx}`)
      await mkdir(outDir, { recursive: true })
      let initBytes: Uint8Array | null = null
      const parts: Array<{ sequence: number; partIndex: number; duration: number; independent: boolean }> = []
      const sealed: Array<{ sequence: number; duration: number; uri: string; partCount: number }> = []
      let segError: string | null = null

      const segmenter = new LlhlsSegmenter({
        directory: outDir,
        runId: idx,
        startSequence: 1,
        callbacks: {
          onInit: info => { initBytes = info.bytes },
          onPart: part => {
            parts.push({
              sequence: part.sequence,
              partIndex: part.partIndex,
              duration: part.duration,
              independent: part.independent,
            })
          },
          onSegmentSealed: seg => {
            sealed.push({ sequence: seg.sequence, duration: seg.duration, uri: seg.uri, partCount: seg.parts.length })
          },
          onError: reason => { segError = reason },
        },
      })

      const args = buildFfmpegArgs(
        { url: pathToFileURL(flvPath).href, realtime: true, videoCodec: 'hevc', inputContainer: 'flv' },
        outDir,
        idx,
        undefined,
        true,
        true,
        true,
      ).filter(arg => arg !== '-re')

      const child = spawnChild(ffmpeg, args, { cwd: outDir, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
      let stderrText = ''
      child.stderr.on('data', chunk => { stderrText += String(chunk) })
      child.stdout.on('data', chunk => { segmenter.push(chunk as Buffer) })
      const exitCode = await new Promise<number | null>(resolve => child.once('close', code => resolve(code)))
      await segmenter.finish(true)

      expect(exitCode, stderrText).toBe(0)
      expect(segError).toBeNull()
      expect(initBytes).not.toBeNull()
      expect(Buffer.from(initBytes!).includes(Buffer.from('hvc1'))).toBe(true)
      // 5s of 2s-GOP HEVC must yield multiple sub-second (~0.5s) parts and >= 2 GOP-sealed segments
      expect(parts.length).toBeGreaterThanOrEqual(6)
      expect(parts.some(p => p.independent)).toBe(true)
      expect(parts.some(p => !p.independent)).toBe(true)
      expect(sealed.length).toBeGreaterThanOrEqual(2)
      expect(sealed[0]!.partCount).toBeGreaterThanOrEqual(3)
    }
  }, 30_000)
})
