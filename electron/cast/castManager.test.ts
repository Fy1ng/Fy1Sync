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
})
