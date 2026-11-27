import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BufferRoleSnapshot } from '../bufferManager'
import { CastManager } from './castManager'
import type { CastBufferSource, CastMuxer } from './castMuxer'

const dirs: string[] = []
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true })
})

describe('CastManager lifecycle', () => {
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
})
