import { EventEmitter } from 'node:events'
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BufferChild, BufferRoleSnapshot } from '../bufferManager'
import { CastManager, type CastManagerOptions, type CastStartInput } from './castManager'
import { CastMuxer, type CastBufferSource } from './castMuxer'
import { fetchDlnaDevice } from './dlnaClient'

const dirs: string[] = []
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true })
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(res => { resolve = res })
  return { promise, resolve }
}

const singleSource: CastStartInput = { videoRole: 'official', audioRole: 'official' }

function localOptions(root: string): CastManagerOptions {
  return {
    userDataDir: root,
    bufferSource: {
      snapshot: () => ({
        role: 'official', generation: 'gen', directory: root, nextSequence: 1, removedDiscontinuities: 0,
        segments: [{ sequence: 0, uri: 'input.ts', duration: 2 }],
      }),
      subscribeSnapshots: () => () => {},
    },
    ffmpegPath: async () => 'ffmpeg',
    ffprobePath: async () => 'ffprobe',
    listInterfaces: () => [{
      name: 'LoopbackTest', address: '127.0.0.1', netmask: '255.0.0.0', cidr: '127.0.0.1/8',
      isVirtual: false, priority: 1,
    }],
  }
}

function rendererHit(address: string) {
  return { address, location: `http://${address}/desc.xml`, usn: `uuid:${address}`, st: 'AVTransport' }
}

describe('CastManager lifecycle', () => {
  it('returns responsive devices within the per-device budget, including optional protocol discovery', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    const fast = rendererHit('192.168.1.50')
    const noBody = rendererHit('192.168.1.51')
    const slowProtocol = rendererHit('192.168.1.52')
    const description = `<service><serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType><controlURL>/av</controlURL></service>`
    const connectionManager = `<service><serviceType>urn:schemas-upnp-org:service:ConnectionManager:1</serviceType><controlURL>/cm</controlURL></service>`
    const cancelBody = vi.fn()
    const cancelProtocol = vi.fn()
    const fetchImpl: typeof fetch = async (url, init) => {
      if (url === fast.location) return new Response(description)
      if (url === noBody.location) return new Response(new ReadableStream({ cancel: cancelBody }))
      if (init?.method === 'POST') return new Response(new ReadableStream({ cancel: cancelProtocol }))
      await new Promise<void>(resolve => setTimeout(resolve, 2_000))
      return new Response(description + connectionManager)
    }
    const root = await mkdtemp(path.join(os.tmpdir(), 'fy1-cast-scan-'))
    dirs.push(root)
    const manager = new CastManager({
      ...localOptions(root),
      discoverSsdp: async () => [noBody, fast, slowProtocol],
      fetchDevice: (url, options) => fetchDlnaDevice(url, { ...options, fetchImpl }),
    })
    try {
      const scan = manager.scanDevices()
      await vi.advanceTimersByTimeAsync(2_501)
      expect(manager.state().scanning).toBe(false)
      expect((await scan).devices.map(device => device.address)).toEqual([fast.address, slowProtocol.address])
      expect(cancelBody).toHaveBeenCalledOnce()
      expect(cancelProtocol).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
      await manager.dispose()
    }
  })

  it.each(['stop during initial output', 'dispose during initial output', 'stop during rebuild output'])(
    'kills FFmpeg and removes its directory on %s', async scenario => {
      const root = await mkdtemp(path.join(os.tmpdir(), 'fy1-cast-stop-'))
      dirs.push(root)
      await writeFile(path.join(root, 'input.ts'), 'fixture')
      const duringRebuild = scenario === 'stop during rebuild output'
      const spawned = deferred<void>()
      const children: Array<{ directory: string; kill: ReturnType<typeof vi.fn> }> = []
      let rebuild: (() => void) | undefined
      const manager = new CastManager({
        ...localOptions(root),
        createMuxer: options => {
          const muxer = new CastMuxer({
            ...options,
            probe: async () => ({ container: 'mpegts', videoCodec: 'h264', audioCodec: 'aac' }),
            onOutput: snapshot => {
              rebuild ??= () => options.onRebuildNeeded?.('generation-changed')
              options.onOutput?.(snapshot)
            },
            spawn: () => {
              const child = Object.assign(new EventEmitter(), {
                stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
                kill: vi.fn(() => { child.emit('close', 0); return true }),
              })
              children.push({ directory: muxer.directory, kill: child.kill })
              if (!duringRebuild || children.length === 2) spawned.resolve()
              return child as unknown as BufferChild
            },
            killTree: async child => { child.kill() },
          })
          return muxer
        },
      })
      const start = manager.start(singleSource)
      try {
        if (duringRebuild) {
          await vi.waitFor(() => expect(children).toHaveLength(1))
          const directory = children[0]!.directory
          // Publish the first muxer's output so the real manager adopts it before rebuilding.
          await writeFile(path.join(directory, 'segment_0_000000000.ts'), 'output')
          await writeFile(path.join(directory, 'raw_0.m3u8'), '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:2.0,\nsegment_0_000000000.ts\n')
          expect((await start).phase).toBe('active')
          rebuild?.()
        }
        await spawned.promise
        expect(manager.state().phase).toBe(duringRebuild ? 'rebuilding' : 'starting')
        await expect(access(children.at(-1)!.directory)).resolves.toBeUndefined()
        if (scenario === 'dispose during initial output') await manager.dispose()
        else expect((await manager.stop()).phase).toBe('idle')
        for (const child of children) {
          expect(child.kill).toHaveBeenCalledOnce()
          await expect(access(child.directory)).rejects.toMatchObject({ code: 'ENOENT' })
        }
        await start
      } finally {
        await manager.dispose()
      }
    },
  )

  it('cleans an interrupted launch while resolving the FFmpeg path and never spawns late', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'fy1-cast-tool-'))
    dirs.push(root)
    const resolvingPath = deferred<void>()
    const toolPath = deferred<string>()
    const spawn = vi.fn(() => { throw new Error('unexpected late spawn') })
    let directory: string | undefined
    const manager = new CastManager({
      ...localOptions(root),
      ffmpegPath: () => { resolvingPath.resolve(); return toolPath.promise },
      createMuxer: options => {
        const muxer = new CastMuxer({
          ...options,
          probe: async () => ({ container: 'mpegts', videoCodec: 'h264', audioCodec: 'aac' }),
          spawn,
        })
        directory = muxer.directory
        return muxer
      },
    })
    const start = manager.start(singleSource)
    try {
      await resolvingPath.promise
      await expect(access(directory!)).resolves.toBeUndefined()
      await manager.stop()
      await expect(access(directory!)).rejects.toMatchObject({ code: 'ENOENT' })
      toolPath.resolve('ffmpeg')
      expect((await start).phase).toBe('idle')
      expect(spawn).not.toHaveBeenCalled()
      await expect(access(directory!)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      toolPath.resolve('ffmpeg')
      await manager.dispose()
    }
  })

  it.each(['buffered discontinuity', 'discontinuity during startup', 'two sources with old anchors'])(
    'starts a playable LAN stream after %s', async scenario => {
      const root = await mkdtemp(path.join(os.tmpdir(), 'fy1-cast-start-discontinuity-'))
      dirs.push(root)
      await writeFile(path.join(root, 'old.ts'), 'before')
      await writeFile(path.join(root, 'new.ts'), 'after')
      const before = { sequence: 0, uri: 'old.ts', duration: 2 }
      const after = { sequence: 1, uri: 'new.ts', duration: 2, discontinuity: true }
      const dual = scenario === 'two sources with old anchors'
      const arrivesDuringStartup = scenario === 'discontinuity during startup'
      let segments = arrivesDuringStartup ? [before] : [before, after]
      const listeners = new Set<Parameters<CastBufferSource['subscribeSnapshots']>[0]>()
      const bufferSource: CastBufferSource = {
        snapshot: role => ({ role, generation: 'gen', directory: root, nextSequence: segments.length, removedDiscontinuities: 0, segments }),
        subscribeSnapshots: listener => { listeners.add(listener); return () => listeners.delete(listener) },
      }
      const launches: Array<{ muxer: CastMuxer; input: Buffer[]; runId: number; start: number }> = []
      const manager = new CastManager({
        ...localOptions(root),
        bufferSource,
        createMuxer: options => {
          const input: Buffer[] = []
          const muxer = new CastMuxer({
            ...options,
            probe: async () => ({ container: 'mpegts', videoCodec: 'h264', audioCodec: 'aac' }),
            transport: async () => {
              const audio = new PassThrough()
              return { audio, audioInput: 'pipe:3', extraPipe: false, close: () => audio.destroy() }
            },
            spawn: () => {
              const child = Object.assign(new EventEmitter(), {
                stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
                kill: () => { child.emit('close', 0); return true },
              })
              child.stdin.on('data', bytes => input.push(bytes))
              return child as unknown as BufferChild
            },
            killTree: async child => { child.kill() },
          })
          launches.push({ muxer, input, runId: options.runId!, start: options.plan.videoStartSequence })
          return muxer
        },
      })
      const anchor = { generation: 'gen', sequence: 0, inSegmentOffset: 0, cc: 0 }
      const anchors = { official: anchor, ...(dual ? { commentary: anchor } : {}) }
      try {
        const start = manager.start({ ...singleSource, audioRole: dual ? 'commentary' : 'official', anchors })
        const expectedLaunches = arrivesDuringStartup ? 2 : 1
        if (arrivesDuringStartup) {
          await vi.waitFor(() => expect(launches[0]?.input.map(String)).toEqual(['before']))
          segments = [before, after]
          for (const listener of listeners) listener('official', bufferSource.snapshot('official'))
        }
        await vi.waitFor(() => expect(launches[expectedLaunches - 1]?.input.map(String)).toEqual(['after']))
        expect(launches.map(launch => launch.start)).toEqual(arrivesDuringStartup ? [0, 1] : [1])
        if (arrivesDuringStartup) {
          await expect(access(launches[0]!.muxer.directory)).rejects.toMatchObject({ code: 'ENOENT' })
        }
        const { muxer, runId } = launches[expectedLaunches - 1]!
        const uri = `segment_${runId}_000000000.ts`
        await writeFile(path.join(muxer.directory, uri), 'output')
        await writeFile(path.join(muxer.directory, `raw_${runId}.m3u8`), `#EXTM3U\n#EXTINF:2.0,\n${uri}\n`)
        const active = await start
        expect(active).toMatchObject({ phase: 'active', error: null })
        const response = await fetch(active.endpoints!.hlsUrl)
        expect(response.ok).toBe(true)
        expect(await response.text()).toContain(uri)

        if (dual) {
          vi.useFakeTimers()
          try {
            manager.reportAnchor(anchors)
            vi.advanceTimersByTime(1_200)
            expect(manager.state().phase).toBe('active')
            expect(launches).toHaveLength(1)
          } finally {
            vi.useRealTimers()
          }
        }
      } finally {
        await manager.dispose()
      }
    },
  )

  it.each(['discontinuity', 'generation-changed'] as const)(
    'stops after one retry and explains repeated %s in Chinese', async reason => {
      const root = await mkdtemp(path.join(os.tmpdir(), 'fy1-cast-start-retry-'))
      dirs.push(root)
      const stop = vi.fn(async () => {})
      const createMuxer = vi.fn((options: ConstructorParameters<typeof CastMuxer>[0]) => ({
        directory: path.join(root, 'cast', String(options.runId)),
        start: async () => {
          options.onRebuildNeeded?.(reason)
          return { recommendedOutput: 'mpegts' }
        },
        stop,
      }) as unknown as CastMuxer)
      const manager = new CastManager({ ...localOptions(root), createMuxer })
      try {
        expect(await manager.start(singleSource)).toMatchObject({
          phase: 'error',
          endpoints: null,
          notice: null,
          error: '投屏启动失败：请确认所选片源已稳定播放，再重试投屏。',
        })
        expect(createMuxer).toHaveBeenCalledTimes(2)
        expect(stop).toHaveBeenCalledTimes(2)
      } finally {
        await manager.dispose()
      }
    },
  )

  it('scans devices, starts LAN server, pushes DLNA, triggers noClientWarning, and stops cleanly', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'fy1-cast-mgr-'))
    dirs.push(root)

    const vSnap: BufferRoleSnapshot = {
      role: 'official',
      generation: 'gen-v',
      directory: path.join(root, 'v'),
      nextSequence: 2,
      removedDiscontinuities: 0,
      segments: [
        { sequence: 0, uri: 'segment_0_000000000.ts', duration: 2 },
        { sequence: 1, uri: 'segment_0_000000001.ts', duration: 2 },
      ],
    }
    const aSnap: BufferRoleSnapshot = {
      role: 'commentary',
      generation: 'gen-a',
      directory: path.join(root, 'a'),
      nextSequence: 2,
      removedDiscontinuities: 0,
      segments: [
        { sequence: 0, uri: 'segment_0_000000000.ts', duration: 2 },
        { sequence: 1, uri: 'segment_0_000000001.ts', duration: 2 },
      ],
    }
    const bufferSource: CastBufferSource = {
      snapshot: role => (role === 'official' ? vSnap : aSnap),
      subscribeSnapshots: () => () => {},
    }

    const dlnaPlay = vi.fn(async () => {})
    const dlnaStop = vi.fn(async () => {})
    const stopMuxer = vi.fn(async () => {})

    const manager = new CastManager({
      userDataDir: root,
      bufferSource,
      ffmpegPath: async () => 'ffmpeg',
      ffprobePath: async () => 'ffprobe',
      listInterfaces: () => [{
        name: 'LoopbackTest',
        address: '127.0.0.1',
        netmask: '255.0.0.0',
        cidr: '127.0.0.1/8',
        isVirtual: false,
        priority: 1,
      }],
      discoverSsdp: async () => [{
        location: 'http://192.168.1.50:8080/desc.xml',
        usn: 'uuid:tv-1',
        st: 'urn:schemas-upnp-org:service:AVTransport:1',
        address: '192.168.1.50',
      }],
      fetchDevice: async () => ({
        id: 'uuid:tv-1',
        friendlyName: '测试电视',
        address: '192.168.1.50',
        location: 'http://192.168.1.50:8080/desc.xml',
        avTransportControlUrl: 'http://192.168.1.50:8080/ctl',
      }),
      dlnaPlay,
      dlnaStop,
      noClientWarningMs: 60,
      createMuxer: opts => {
        const fake = {
          muxId: 'fake-mux',
          directory: root,
          start: async () => {
            const compat = {
              videoCodec: 'h264',
              audioCodec: 'aac',
              videoContainer: 'mpegts' as const,
              audioContainer: 'mpegts' as const,
              supportsTsOutput: true,
              supportsFmp4Output: true,
              recommendedOutput: 'mpegts' as const,
            }
            opts.onOutput?.({
              muxId: 'fake-mux',
              directory: root,
              outputContainer: 'mpegts',
              compatibility: compat,
              playlistPath: path.join(root, 'index.m3u8'),
              segments: [{ sequence: 0, uri: 'segment_0_000000000.ts', duration: 2, filePath: path.join(root, 's.ts') }],
              nextSequence: 1,
              removedDiscontinuities: 0,
              totalEmittedDurationSeconds: 10,
              lastSegmentEndPdtMs: null,
            })
            return compat
          },
          outputSnapshot: () => ({
            muxId: 'fake-mux',
            directory: root,
            outputContainer: 'mpegts' as const,
            compatibility: {
              videoCodec: 'h264',
              audioCodec: 'aac',
              videoContainer: 'mpegts' as const,
              audioContainer: 'mpegts' as const,
              supportsTsOutput: true,
              supportsFmp4Output: true,
              recommendedOutput: 'mpegts' as const,
            },
            playlistPath: path.join(root, 'index.m3u8'),
            segments: [{ sequence: 0, uri: 'segment_0_000000000.ts', duration: 2, filePath: path.join(root, 's.ts') }],
            nextSequence: 1,
            removedDiscontinuities: 0,
          }),
          stop: stopMuxer,
        }
        return fake as unknown as CastMuxer
      },
    })

    try {
      const scanned = await manager.scanDevices('127.0.0.1')
      expect(scanned.devices).toHaveLength(1)
      expect(scanned.devices[0]!.friendlyName).toBe('测试电视')

      const started = await manager.start({
        bindAddress: '127.0.0.1',
        videoRole: 'official',
        audioRole: 'commentary',
        format: 'hls',
        deviceId: 'uuid:tv-1',
        anchors: {
          official: { generation: 'gen-v', sequence: 0, inSegmentOffset: 1.0, cc: 0 },
          commentary: { generation: 'gen-a', sequence: 0, inSegmentOffset: 0.5, cc: 0 },
        },
      })
      expect(started.phase).toBe('active')
      expect(started.endpoints?.hlsUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/cast\/[a-f0-9]{32}\/index\.m3u8$/)
      expect(dlnaPlay).toHaveBeenCalledOnce()

      await vi.waitFor(() => expect(manager.state().noClientWarning).toBe(true), { timeout: 1000 })

      const stopped = await manager.stop()
      expect(stopped.phase).toBe('idle')
      expect(stopped.endpoints).toBeNull()
      expect(dlnaStop).toHaveBeenCalledOnce()
      expect(stopMuxer).toHaveBeenCalledOnce()
    } finally {
      await manager.dispose()
    }
  })

  it('keeps fMP4 pcAheadSeconds rock-steady across 3s segment bursts and staggered 1s anchor/telemetry updates', async () => {
    vi.useFakeTimers()
    try {
      const root = await mkdtemp(path.join(os.tmpdir(), 'fy1-cast-sync-'))
      dirs.push(root)

      const segments = Array.from({ length: 12 }, (_, i) => ({
        sequence: i,
        uri: `segment_0_${String(i).padStart(9, '0')}.ts`,
        duration: 3,
      }))
      const vSnap: BufferRoleSnapshot = {
        role: 'official',
        generation: 'gen-v',
        directory: path.join(root, 'v'),
        nextSequence: segments.length,
        removedDiscontinuities: 0,
        segments,
      }
      const bufferSource: CastBufferSource = {
        snapshot: () => vSnap,
        subscribeSnapshots: () => () => {},
      }

      let serverLatestVideoSeconds = 3
      let telemetrySink: ((t: {
        clientIp: string
        edgeLagSeconds: number
        mediaTimeSeconds?: number | null
        mode: 'fmp4' | 'hls'
        state: 'playing' | 'paused' | 'buffering'
        receivedAt: number
      } | null) => void) | undefined

      const manager = new CastManager({
        userDataDir: root,
        bufferSource,
        ffmpegPath: async () => 'ffmpeg',
        ffprobePath: async () => 'ffprobe',
        listInterfaces: () => [{
          name: 'LoopbackTest',
          address: '127.0.0.1',
          netmask: '255.0.0.0',
          cidr: '127.0.0.1/8',
          isVirtual: false,
          priority: 1,
        }],
        createServer: opts => {
          telemetrySink = opts.onClientTelemetry
          return {
            start: async () => ({
              baseUrl: 'http://127.0.0.1:45000/cast/test',
              hlsUrl: 'http://127.0.0.1:45000/cast/test/index.m3u8',
              tsUrl: 'http://127.0.0.1:45000/cast/test/live.ts',
              mp4Url: 'http://127.0.0.1:45000/cast/test/live.mp4',
              watchUrl: 'http://127.0.0.1:45000/cast/test/watch',
              bindAddress: '127.0.0.1',
              port: 45000,
            }),
            endpoints: () => ({
              baseUrl: 'http://127.0.0.1:45000/cast/test',
              hlsUrl: 'http://127.0.0.1:45000/cast/test/index.m3u8',
              tsUrl: 'http://127.0.0.1:45000/cast/test/live.ts',
              mp4Url: 'http://127.0.0.1:45000/cast/test/live.mp4',
              watchUrl: 'http://127.0.0.1:45000/cast/test/watch',
              bindAddress: '127.0.0.1',
              port: 45000,
            }),
            notifyReload: () => {},
            close: async () => {},
          } as never
        },
        createMuxer: opts => {
          const compat = {
            videoCodec: 'h264',
            audioCodec: 'aac',
            videoContainer: 'mpegts' as const,
            audioContainer: 'mpegts' as const,
            supportsTsOutput: true,
            supportsFmp4Output: true,
            recommendedOutput: 'mpegts' as const,
          }
          const fake = {
            muxId: 'fake-mux',
            directory: root,
            fmp4: {
              get firstVideoSeconds() { return 0 },
              get latestVideoSeconds() { return serverLatestVideoSeconds },
            },
            start: async () => {
              const initialSegments = segments.slice(0, 3).map(seg => ({
                ...seg,
                filePath: path.join(root, seg.uri),
              }))
              opts.onOutput?.({
                muxId: 'fake-mux',
                directory: root,
                outputContainer: 'mpegts',
                compatibility: compat,
                playlistPath: path.join(root, 'index.m3u8'),
                segments: initialSegments,
                nextSequence: 3,
                removedDiscontinuities: 0,
                totalEmittedDurationSeconds: 9,
                lastSegmentEndPdtMs: null,
              })
              return compat
            },
            outputSnapshot: () => ({
              muxId: 'fake-mux',
              directory: root,
              outputContainer: 'mpegts' as const,
              compatibility: compat,
              playlistPath: path.join(root, 'index.m3u8'),
              segments: [{ sequence: 0, uri: 'segment_0_000000000.ts', duration: 3, filePath: path.join(root, 's.ts') }],
              nextSequence: 1,
              removedDiscontinuities: 0,
              totalEmittedDurationSeconds: serverLatestVideoSeconds,
              lastSegmentEndPdtMs: null,
            }),
            stop: async () => {},
          }
          return fake as unknown as CastMuxer
        },
      })

      try {
        await manager.start({
          bindAddress: '127.0.0.1',
          videoRole: 'official',
          audioRole: 'official',
          format: 'hls',
          anchors: { official: { generation: 'gen-v', sequence: 0, inSegmentOffset: 0, cc: 0 } },
        })

        const observedDiffs: number[] = []
        // Simulate 15 seconds of perfectly synchronized 1.0x playback while server tail jumps in 3s bursts
        // and PC anchors (t = n.0s) are staggered by 400ms from iPad telemetry (t = n.4s).
        for (let step = 0; step < 150; step++) {
          const tSec = step * 0.1
          if (step > 0 && step % 30 === 0) serverLatestVideoSeconds += 3
          if (step % 10 === 0) {
            const seq = Math.floor(tSec / 3)
            manager.reportAnchor({
              official: { generation: 'gen-v', sequence: seq, inSegmentOffset: tSec - seq * 3, cc: 0 },
            })
            const ahead = manager.state().syncStatus.pcAheadSeconds
            if (ahead !== null) observedDiffs.push(ahead)
          }
          if (step % 10 === 4) {
            telemetrySink?.({
              clientIp: '127.0.0.1',
              edgeLagSeconds: Math.max(0.5, serverLatestVideoSeconds - tSec),
              mediaTimeSeconds: tSec,
              mode: 'fmp4',
              state: 'playing',
              receivedAt: Date.now(),
            })
            const ahead = manager.state().syncStatus.pcAheadSeconds
            if (ahead !== null) observedDiffs.push(ahead)
          }
          vi.advanceTimersByTime(100)
        }

        expect(observedDiffs.length).toBeGreaterThanOrEqual(25)
        for (const diff of observedDiffs) {
          expect(Math.abs(diff)).toBeLessThanOrEqual(0.1)
        }
      } finally {
        await manager.dispose()
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps dual-role and single-role pcAheadSeconds smooth with zero jump across 180s buffer evictions', async () => {
    vi.useFakeTimers()
    try {
      const root = await mkdtemp(path.join(os.tmpdir(), 'fy1-cast-evict-'))
      dirs.push(root)

      const windowSegments = (firstSeq: number, count: number) => Array.from({ length: count }, (_, idx) => ({
        sequence: firstSeq + idx,
        uri: `segment_0_${String(firstSeq + idx).padStart(9, '0')}.ts`,
        duration: 3,
      }))

      let vSnap: BufferRoleSnapshot = {
        role: 'official',
        generation: 'gen-v',
        directory: path.join(root, 'v'),
        nextSequence: 60,
        removedDiscontinuities: 0,
        segments: windowSegments(0, 60),
      }
      let aSnap: BufferRoleSnapshot = {
        role: 'commentary',
        generation: 'gen-a',
        directory: path.join(root, 'a'),
        nextSequence: 70,
        removedDiscontinuities: 0,
        segments: windowSegments(10, 60),
      }
      const snapshotListeners = new Set<(role: 'official' | 'commentary', snap: BufferRoleSnapshot | null) => void>()
      const bufferSource: CastBufferSource = {
        snapshot: role => (role === 'official' ? vSnap : aSnap),
        subscribeSnapshots: fn => { snapshotListeners.add(fn); return () => snapshotListeners.delete(fn) },
      }

      let telemetrySink: ((t: {
        clientIp: string
        edgeLagSeconds: number
        mediaTimeSeconds?: number | null
        mode: 'fmp4' | 'hls'
        state: 'playing' | 'paused' | 'buffering'
        receivedAt: number
      } | null) => void) | undefined
      let muxerCreateCount = 0

      const manager = new CastManager({
        userDataDir: root,
        bufferSource,
        ffmpegPath: async () => 'ffmpeg',
        ffprobePath: async () => 'ffprobe',
        listInterfaces: () => [{
          name: 'LoopbackTest',
          address: '127.0.0.1',
          netmask: '255.0.0.0',
          cidr: '127.0.0.1/8',
          isVirtual: false,
          priority: 1,
        }],
        createServer: opts => {
          telemetrySink = opts.onClientTelemetry
          const ep = {
            baseUrl: 'http://127.0.0.1:45001/cast/test',
            hlsUrl: 'http://127.0.0.1:45001/cast/test/index.m3u8',
            tsUrl: 'http://127.0.0.1:45001/cast/test/live.ts',
            mp4Url: 'http://127.0.0.1:45001/cast/test/live.mp4',
            watchUrl: 'http://127.0.0.1:45001/cast/test/watch',
            bindAddress: '127.0.0.1',
            port: 45001,
          }
          return {
            start: async () => ep,
            endpoints: () => ep,
            notifyReload: () => {},
            close: async () => {},
          } as never
        },
        createMuxer: opts => {
          muxerCreateCount += 1
          const compat = {
            videoCodec: 'h264',
            audioCodec: 'aac',
            videoContainer: 'mpegts' as const,
            audioContainer: 'mpegts' as const,
            supportsTsOutput: true,
            supportsFmp4Output: true,
            recommendedOutput: 'mpegts' as const,
          }
          const fake = {
            muxId: `fake-mux-${muxerCreateCount}`,
            directory: root,
            fmp4: {
              get firstVideoSeconds() { return 0 },
              get latestVideoSeconds() { return 240 },
            },
            start: async () => {
              opts.onOutput?.({
                muxId: `fake-mux-${muxerCreateCount}`,
                directory: root,
                outputContainer: 'mpegts',
                compatibility: compat,
                playlistPath: path.join(root, 'index.m3u8'),
                segments: [
                  { sequence: 0, uri: 's0.ts', duration: 3, filePath: path.join(root, 's0.ts') },
                  { sequence: 1, uri: 's1.ts', duration: 3, filePath: path.join(root, 's1.ts') },
                  { sequence: 2, uri: 's2.ts', duration: 3, filePath: path.join(root, 's2.ts') },
                ],
                nextSequence: 3,
                removedDiscontinuities: 0,
                totalEmittedDurationSeconds: 9,
                lastSegmentEndPdtMs: null,
              })
              return compat
            },
            outputSnapshot: () => ({
              muxId: `fake-mux-${muxerCreateCount}`,
              directory: root,
              outputContainer: 'mpegts' as const,
              compatibility: compat,
              playlistPath: path.join(root, 'index.m3u8'),
              segments: [{ sequence: 0, uri: 's0.ts', duration: 3, filePath: path.join(root, 's0.ts') }],
              nextSequence: 1,
              removedDiscontinuities: 0,
              totalEmittedDurationSeconds: 240,
              lastSegmentEndPdtMs: null,
            }),
            stop: async () => {},
          }
          return fake as unknown as CastMuxer
        },
      })

      try {
        // Dual-role playback running 225s across a 180s sliding buffer window (evicting seq 0..14)
        await manager.start({
          bindAddress: '127.0.0.1',
          videoRole: 'official',
          audioRole: 'commentary',
          format: 'hls',
          anchors: {
            official: { generation: 'gen-v', sequence: 0, inSegmentOffset: 0.5, cc: 0 },
            commentary: { generation: 'gen-a', sequence: 10, inSegmentOffset: 0.5, cc: 0 },
          },
        })

        const observedDiffs: number[] = []
        let nextEvict = 1
        // Cast client plays steadily 1.5s behind PC across the 180s eviction cliff
        for (let tSec = 10; tSec <= 225; tSec += 1) {
          // Advance sliding 180s window once playhead approaches the live tail
          while (nextEvict * 3 + 180 <= tSec + 12) {
            vSnap = { ...vSnap, nextSequence: nextEvict + 60, segments: windowSegments(nextEvict, 60) }
            aSnap = { ...aSnap, nextSequence: 10 + nextEvict + 60, segments: windowSegments(10 + nextEvict, 60) }
            for (const fn of snapshotListeners) {
              fn('official', vSnap)
              fn('commentary', aSnap)
            }
            nextEvict += 1
          }
          const vSeq = Math.floor(tSec / 3)
          const vOff = tSec - vSeq * 3
          const aSeq = 10 + vSeq
          manager.reportAnchor({
            official: { generation: 'gen-v', sequence: vSeq, inSegmentOffset: vOff, cc: 0 },
            commentary: { generation: 'gen-a', sequence: aSeq, inSegmentOffset: vOff, cc: 0 },
          })
          vi.advanceTimersByTime(400)
          telemetrySink?.({
            clientIp: '127.0.0.1',
            edgeLagSeconds: 2.0,
            mediaTimeSeconds: tSec + 0.4 - 1.5,
            mode: 'fmp4',
            state: 'playing',
            receivedAt: Date.now(),
          })
          const ahead = manager.state().syncStatus.pcAheadSeconds
          expect(ahead).not.toBeNull()
          observedDiffs.push(ahead!)
          vi.advanceTimersByTime(600)
        }

        // Confirm original seq 0 was genuinely evicted long before the end, muxer never spuriously rebuilt,
        // and pcAheadSeconds stayed rock-steady near +1.5s with zero -115s..-180s jump or null drop.
        expect(vSnap.segments[0]!.sequence).toBeGreaterThanOrEqual(15)
        expect(muxerCreateCount).toBe(1)
        expect(observedDiffs.length).toBeGreaterThan(200)
        for (const diff of observedDiffs) {
          expect(Math.abs(diff - 1.5)).toBeLessThanOrEqual(0.2)
        }
      } finally {
        await manager.dispose()
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('preserves the new session queued rebuild when the old session finishes a DLNA push', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'fy1-cast-rebuild-session-'))
    dirs.push(root)
    const hit = rendererHit('192.168.1.50')
    const device = {
      id: hit.usn, address: hit.address, location: hit.location, friendlyName: 'Test TV',
      avTransportControlUrl: `http://${hit.address}/av`,
    }
    const oldPushStarted = deferred<void>()
    const oldPush = deferred<void>()
    const newOutput = deferred<void>()
    const newRebuildStarted = deferred<void>()
    const rebuildHooks: Array<() => void> = []
    const dlnaPlay = vi.fn(async () => {})
      .mockImplementationOnce(async () => {})
      .mockImplementationOnce(() => { oldPushStarted.resolve(); return oldPush.promise })
    const manager = new CastManager({
      ...localOptions(root),
      discoverSsdp: async () => [hit],
      fetchDevice: async () => device,
      dlnaPlay,
      dlnaStop: async () => {},
      createMuxer: options => {
        rebuildHooks.push(() => options.onRebuildNeeded?.('generation-changed'))
        const id = rebuildHooks.length
        const directory = path.join(root, 'cast', 'mux-' + id)
        const compatibility = {
          videoCodec: 'h264', audioCodec: 'aac', videoContainer: 'mpegts', audioContainer: 'mpegts',
          supportsTsOutput: true, supportsFmp4Output: true, recommendedOutput: 'mpegts',
        } as const
        const output = {
          muxId: String(id), directory, outputContainer: 'mpegts' as const, compatibility,
          playlistPath: path.join(directory, 'index.m3u8'), nextSequence: 1, removedDiscontinuities: 0,
          totalEmittedDurationSeconds: 2, lastSegmentEndPdtMs: null,
          segments: [{ sequence: 0, uri: 's.ts', duration: 2, filePath: path.join(directory, 's.ts') }],
        }
        return {
          directory,
          start: async () => {
            if (id === 4) {
              newRebuildStarted.resolve()
              await newOutput.promise
            }
            options.onOutput?.(output)
            return compatibility
          },
          outputSnapshot: () => output,
          stop: async () => {},
        } as unknown as CastMuxer
      },
    })
    try {
      await manager.scanDevices()
      expect((await manager.start({ ...singleSource, deviceId: device.id })).phase).toBe('active')
      rebuildHooks[0]!()
      await oldPushStarted.promise
      await manager.stop()
      expect((await manager.start(singleSource)).phase).toBe('active')
      rebuildHooks[2]!()
      await newRebuildStarted.promise
      manager.reportAnchor({ official: { generation: 'gen', sequence: 0, inSegmentOffset: 0, cc: 0 } })
      oldPush.resolve()
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(rebuildHooks).toHaveLength(4)
      newOutput.resolve()
      await vi.waitFor(() => expect(rebuildHooks).toHaveLength(5))
      await vi.waitFor(() => expect(manager.state().phase).toBe('active'))
    } finally {
      oldPush.resolve()
      newOutput.resolve()
      await manager.dispose()
    }
  })

  it('queues and chains onRebuildNeeded signals arriving during launchMuxer startup and while rebuildInFlight is true', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'fy1-cast-rebuild-'))
    dirs.push(root)

    const snap: BufferRoleSnapshot = {
      role: 'official',
      generation: 'gen-1',
      directory: path.join(root, 'v'),
      nextSequence: 4,
      removedDiscontinuities: 0,
      segments: [
        { sequence: 0, uri: 's0.ts', duration: 2 },
        { sequence: 1, uri: 's1.ts', duration: 2 },
        { sequence: 2, uri: 's2.ts', duration: 2 },
        { sequence: 3, uri: 's3.ts', duration: 2 },
      ],
    }
    const bufferSource: CastBufferSource = {
      snapshot: () => snap,
      subscribeSnapshots: () => () => {},
    }

    const rebuildHooks: Array<(reason: 'generation-changed' | 'discontinuity' | 'muxer-exited') => void> = []
    let launchCount = 0
    let releaseSecondStart: (() => void) | undefined

    const manager = new CastManager({
      userDataDir: root,
      bufferSource,
      ffmpegPath: async () => 'ffmpeg',
      ffprobePath: async () => 'ffprobe',
      listInterfaces: () => [{
        name: 'LoopbackTest',
        address: '127.0.0.1',
        netmask: '255.0.0.0',
        cidr: '127.0.0.1/8',
        isVirtual: false,
        priority: 1,
      }],
      createServer: () => {
        const ep = {
          baseUrl: 'http://127.0.0.1:45002/cast/test',
          hlsUrl: 'http://127.0.0.1:45002/cast/test/index.m3u8',
          tsUrl: 'http://127.0.0.1:45002/cast/test/live.ts',
          mp4Url: 'http://127.0.0.1:45002/cast/test/live.mp4',
          watchUrl: 'http://127.0.0.1:45002/cast/test/watch',
          bindAddress: '127.0.0.1',
          port: 45002,
        }
        return {
          start: async () => ep,
          endpoints: () => ep,
          notifyReload: () => {},
          close: async () => {},
        } as never
      },
      createMuxer: opts => {
        const id = ++launchCount
        if (opts.onRebuildNeeded) {
          rebuildHooks.push(reason => opts.onRebuildNeeded?.(reason))
        }
        const compat = {
          videoCodec: 'h264',
          audioCodec: 'aac',
          videoContainer: 'mpegts' as const,
          audioContainer: 'mpegts' as const,
          supportsTsOutput: true,
          supportsFmp4Output: true,
          recommendedOutput: 'mpegts' as const,
        }
        const out = {
          muxId: `mux-${id}`,
          directory: path.join(root, `mux-${id}`),
          outputContainer: 'mpegts' as const,
          compatibility: compat,
          playlistPath: path.join(root, 'index.m3u8'),
          segments: [
            { sequence: 0, uri: 's0.ts', duration: 2, filePath: path.join(root, 's0.ts') },
            { sequence: 1, uri: 's1.ts', duration: 2, filePath: path.join(root, 's1.ts') },
            { sequence: 2, uri: 's2.ts', duration: 2, filePath: path.join(root, 's2.ts') },
          ],
          nextSequence: 3,
          removedDiscontinuities: 0,
          totalEmittedDurationSeconds: 6,
          lastSegmentEndPdtMs: null,
        }
        return {
          muxId: out.muxId,
          directory: out.directory,
          start: async () => {
            if (id === 2) {
              // Hold the second muxer in-flight during startup so a mid-rebuild signal fires while
              // this.muxer === null AND rebuildInFlight === true!
              await new Promise<void>(resolve => { releaseSecondStart = resolve })
              opts.onRebuildNeeded?.('generation-changed')
              return compat
            }
            opts.onOutput?.(out)
            return compat
          },
          outputSnapshot: () => (id === 2 ? null : out),
          stop: async () => {},
        } as unknown as CastMuxer
      },
    })

    try {
      const started = await manager.start({
        bindAddress: '127.0.0.1',
        videoRole: 'official',
        audioRole: 'official',
        format: 'hls',
      })
      expect(started.phase).toBe('active')
      expect(launchCount).toBe(1)

      // Trigger first rebuild from active muxer #1 -> launches muxer #2 which stays in-flight
      rebuildHooks[0]!('discontinuity')
      await vi.waitFor(() => expect(launchCount).toBe(2), { timeout: 1000 })
      expect(manager.state().phase).toBe('rebuilding')

      // Release muxer #2 which immediately emits 'generation-changed' while this.muxer === null
      // and rebuildInFlight === true -> must abort #2 and automatically chain muxer #3!
      releaseSecondStart?.()
      await vi.waitFor(() => expect(launchCount).toBe(3), { timeout: 2000 })
      await vi.waitFor(() => expect(manager.state().phase).toBe('active'), { timeout: 2000 })
    } finally {
      await manager.dispose()
    }
  })

  it('freezes unsealed LL-HLS anchor pair, waits for those exact sequences to seal, and ignores unsealed ticks during drift checks', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'fy1-cast-llhls-anchor-'))
    dirs.push(root)
    const listeners = new Set<(role: 'official' | 'commentary', snap: BufferRoleSnapshot | null) => void>()
    const snapshots: Record<'official' | 'commentary', BufferRoleSnapshot> = {
      official: {
        role: 'official',
        generation: 'gen-off',
        directory: root,
        nextSequence: 2,
        removedDiscontinuities: 0,
        segments: [{ sequence: 1, uri: 'segment_0_000000001.m4s', init: 'init_0.mp4', duration: 4 }],
      },
      commentary: {
        role: 'commentary',
        generation: 'gen-com',
        directory: root,
        nextSequence: 2,
        removedDiscontinuities: 0,
        segments: [{ sequence: 1, uri: 'segment_0_000000001.m4s', init: 'init_0.mp4', duration: 4 }],
      },
    }
    const compat = {
      videoCodec: 'h264',
      audioCodec: 'aac',
      videoContainer: 'fmp4' as const,
      audioContainer: 'fmp4' as const,
      supportsTsOutput: true,
      supportsFmp4Output: true,
      recommendedOutput: 'mpegts' as const,
    }
    let receivedPlan: { videoStartSequence: number; audioStartSequence: number; audioItsoffsetSeconds: number } | null = null
    let muxerStarts = 0

    const manager = new CastManager({
      ...localOptions(root),
      driftDebounceMs: 50,
      bufferSource: {
        snapshot: role => (role === 'official' || role === 'commentary' ? snapshots[role] : null),
        subscribeSnapshots: listener => {
          listeners.add(listener as (role: 'official' | 'commentary', snap: BufferRoleSnapshot | null) => void)
          return () => { listeners.delete(listener as (role: 'official' | 'commentary', snap: BufferRoleSnapshot | null) => void) }
        },
      },
      createMuxer: opts => {
        muxerStarts++
        receivedPlan = {
          videoStartSequence: opts.plan.videoStartSequence,
          audioStartSequence: opts.plan.audioStartSequence,
          audioItsoffsetSeconds: opts.plan.audioItsoffsetSeconds,
        }
        const out = {
          muxId: `mux-${muxerStarts}`,
          directory: root,
          outputContainer: 'mpegts' as const,
          compatibility: compat,
          playlistPath: path.join(root, 'index.m3u8'),
          segments: [{ sequence: 0, uri: 's0.ts', duration: 2, filePath: path.join(root, 's0.ts') }],
          nextSequence: 1,
          removedDiscontinuities: 0,
          totalEmittedDurationSeconds: 2,
          lastSegmentEndPdtMs: null,
        }
        return {
          muxId: out.muxId,
          directory: out.directory,
          start: async () => { opts.onOutput?.(out); return compat },
          outputSnapshot: () => out,
          stop: async () => {},
        } as unknown as CastMuxer
      },
    })

    try {
      // Start cast when official is on unsealed SN=2 (offset 1.2s) and commentary is on sealed SN=1 (offset 0.7s)
      const startPromise = manager.start({
        bindAddress: '127.0.0.1',
        videoRole: 'official',
        audioRole: 'commentary',
        format: 'hls',
        anchors: {
          official: { generation: 'gen-off', sequence: 2, inSegmentOffset: 1.2, cc: 0 },
          commentary: { generation: 'gen-com', sequence: 1, inSegmentOffset: 0.7, cc: 0 },
        },
      })

      // Seal SN=2 on official after 60ms -> frozen pair (official SN=2 @ 1.2s, commentary SN=1 @ 0.7s) resolves cleanly!
      await new Promise(r => setTimeout(r, 60))
      expect(muxerStarts).toBe(0)
      snapshots.official = {
        ...snapshots.official,
        nextSequence: 3,
        segments: [
          ...snapshots.official.segments,
          { sequence: 2, uri: 'segment_0_000000002.m4s', init: 'init_0.mp4', duration: 4 },
        ],
      }
      for (const listener of listeners) listener('official', snapshots.official)

      const started = await startPromise
      expect(started.phase).toBe('active')
      expect(receivedPlan).toEqual({
        videoStartSequence: 2,
        audioStartSequence: 1,
        audioItsoffsetSeconds: 0.5,
      })

      // Staggered dual LL-HLS GOP drift check: report a real 2.0s offset drift while official is on
      // unsealed SN=3 (commentary on sealed SN=1). CastManager freezes that pair, does NOT rebuild
      // before SN=3 seals, and triggers drift rebuild as soon as SN=3 seals even if commentary then
      // moves onto its own unsealed SN=2!
      manager.reportAnchor({
        official: { generation: 'gen-off', sequence: 3, inSegmentOffset: 2.5, cc: 0 },
        commentary: { generation: 'gen-com', sequence: 1, inSegmentOffset: 0.0, cc: 0 },
      })
      await new Promise(r => setTimeout(r, 90))
      expect(muxerStarts).toBe(1)

      // Seal official SN=3 while commentary moves to unsealed SN=2 (staggered phase: never both sealed at live head)
      snapshots.official = {
        ...snapshots.official,
        nextSequence: 4,
        segments: [
          ...snapshots.official.segments,
          { sequence: 3, uri: 'segment_0_000000003.m4s', init: 'init_0.mp4', duration: 4 },
        ],
      }
      manager.reportAnchor({
        official: { generation: 'gen-off', sequence: 3, inSegmentOffset: 2.6, cc: 0 },
        commentary: { generation: 'gen-com', sequence: 2, inSegmentOffset: 0.1, cc: 0 },
      })
      for (const listener of listeners) listener('official', snapshots.official)

      // Frozen pair (official SN=3 @ 2.5s, commentary SN=1 @ 0.0s) triggers drift rebuild!
      // Once rebuilding starts (waiting for latest commentary SN=2 to seal), sealing SN=2 lets rebuild #2 finish.
      await vi.waitFor(() => expect(manager.state().phase).toBe('rebuilding'), { timeout: 1_000 })
      snapshots.commentary = {
        ...snapshots.commentary,
        nextSequence: 3,
        segments: [
          ...snapshots.commentary.segments,
          { sequence: 2, uri: 'segment_0_000000002.m4s', init: 'init_0.mp4', duration: 4 },
        ],
      }
      for (const listener of listeners) listener('commentary', snapshots.commentary)
      await vi.waitFor(() => expect(muxerStarts).toBe(2), { timeout: 1_500 })

      // Stopping while an unsealed drift check is active immediately cancels timers & snapshot listeners
      manager.reportAnchor({
        official: { generation: 'gen-off', sequence: 4, inSegmentOffset: 0.4, cc: 0 },
        commentary: { generation: 'gen-com', sequence: 2, inSegmentOffset: 0.4, cc: 0 },
      })
      await manager.stop()
      expect(listeners.size).toBe(0)
    } finally {
      await manager.dispose()
    }
  })

  it('does not prematurely time out frozen drift checks on 16s staggered long-GOP LL-HLS streams', async () => {
    vi.useFakeTimers()
    const root = await mkdtemp(path.join(os.tmpdir(), 'fy1-cast-longgop-'))
    dirs.push(root)
    const listeners = new Set<(role: 'official' | 'commentary', snap: BufferRoleSnapshot | null) => void>()
    const snapshots: Record<'official' | 'commentary', BufferRoleSnapshot> = {
      official: {
        role: 'official',
        generation: 'gen-off',
        directory: root,
        nextSequence: 2,
        removedDiscontinuities: 0,
        segments: [{ sequence: 1, uri: 'segment_0_000000001.m4s', init: 'init_0.mp4', duration: 16 }],
      },
      commentary: {
        role: 'commentary',
        generation: 'gen-com',
        directory: root,
        nextSequence: 2,
        removedDiscontinuities: 0,
        segments: [{ sequence: 1, uri: 'segment_0_000000001.m4s', init: 'init_0.mp4', duration: 16 }],
      },
    }
    const compat = {
      videoCodec: 'h264',
      audioCodec: 'aac',
      videoContainer: 'fmp4' as const,
      audioContainer: 'fmp4' as const,
      supportsTsOutput: true,
      supportsFmp4Output: true,
      recommendedOutput: 'mpegts' as const,
    }
    let muxerStarts = 0
    const manager = new CastManager({
      ...localOptions(root),
      driftDebounceMs: 50,
      bufferSource: {
        snapshot: role => (role === 'official' || role === 'commentary' ? snapshots[role] : null),
        subscribeSnapshots: listener => {
          listeners.add(listener as (role: 'official' | 'commentary', snap: BufferRoleSnapshot | null) => void)
          return () => { listeners.delete(listener as (role: 'official' | 'commentary', snap: BufferRoleSnapshot | null) => void) }
        },
      },
      createMuxer: opts => {
        muxerStarts++
        const out = {
          muxId: `mux-${muxerStarts}`,
          directory: root,
          outputContainer: 'mpegts' as const,
          compatibility: compat,
          playlistPath: path.join(root, 'index.m3u8'),
          segments: [{ sequence: 0, uri: 's0.ts', duration: 2, filePath: path.join(root, 's0.ts') }],
          nextSequence: 1,
          removedDiscontinuities: 0,
          totalEmittedDurationSeconds: 2,
          lastSegmentEndPdtMs: null,
        }
        return {
          muxId: out.muxId,
          directory: out.directory,
          start: async () => { opts.onOutput?.(out); return compat },
          outputSnapshot: () => out,
          stop: async () => {},
        } as unknown as CastMuxer
      },
    })

    try {
      const started = await manager.start({
        bindAddress: '127.0.0.1',
        videoRole: 'official',
        audioRole: 'commentary',
        format: 'hls',
        anchors: {
          official: { generation: 'gen-off', sequence: 1, inSegmentOffset: 14, cc: 0 },
          commentary: { generation: 'gen-com', sequence: 1, inSegmentOffset: 14, cc: 0 },
        },
      })
      expect(started.phase).toBe('active')
      expect(muxerStarts).toBe(1)

      // Official enters unsealed 16s GOP (SN=2) while commentary is on sealed SN=1 with a 2.5s drift.
      // Continuous 0.5s reports over 14s must NOT cause the frozen pair to time out at 8s!
      for (let tick = 0; tick < 28; tick++) {
        manager.reportAnchor({
          official: { generation: 'gen-off', sequence: 2, inSegmentOffset: 0.5 + tick * 0.5, cc: 0 },
          commentary: { generation: 'gen-com', sequence: 1, inSegmentOffset: 13.5, cc: 0 },
        })
        await vi.advanceTimersByTimeAsync(500)
      }
      expect(muxerStarts).toBe(1)

      // At t=14s, official SN=2 seals -> frozen pair evaluates immediately and triggers rebuild!
      snapshots.official = {
        ...snapshots.official,
        nextSequence: 3,
        segments: [
          ...snapshots.official.segments,
          { sequence: 2, uri: 'segment_0_000000002.m4s', init: 'init_0.mp4', duration: 16 },
        ],
      }
      for (const listener of listeners) listener('official', snapshots.official)
      await vi.advanceTimersByTimeAsync(100)
      expect(muxerStarts).toBe(2)
    } finally {
      await manager.dispose()
      vi.useRealTimers()
    }
  })
})
