import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { deflateSync } from 'node:zlib'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { BufferFileLease, BufferRoleSnapshot, Role } from './bufferManager'
import { BufferManager } from './bufferManager'
import { MediaCapture, saveFileAtomically } from './mediaCapture'
import { RecordingManager, type RecordingBufferSource } from './recordingManager'
import { extractPreviewFrame, probeLocalMedia } from './recordingExporter'
import { DEFAULT_RECORDING_PREFERENCES } from '../src/core/recordingLayout'

const execFileAsync = promisify(execFile)

const REPO_ROOT = path.resolve(__dirname, '..')
const BUNDLED_FFMPEG = path.join(REPO_ROOT, '.packaging', 'tools', 'ffmpeg', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')
const BUNDLED_FFPROBE = path.join(REPO_ROOT, '.packaging', 'tools', 'ffmpeg', process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe')

async function hasPreparedFfmpeg(): Promise<boolean> {
  try {
    const [a, b] = await Promise.all([fs.stat(BUNDLED_FFMPEG), fs.stat(BUNDLED_FFPROBE)])
    return a.isFile() && b.isFile()
  } catch {
    return false
  }
}

function makeSolidPng(width: number, height: number, r: number, g: number, b: number): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const crcTable = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    crcTable[n] = c >>> 0
  }
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length, 0)
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
    let crc = 0xffffffff
    for (let i = 0; i < body.length; i++) crc = crcTable[(crc ^ body[i]!) & 0xff]! ^ (crc >>> 8)
    const crcBuf = Buffer.alloc(4)
    crcBuf.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 0)
    return Buffer.concat([len, body, crcBuf])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  const stride = 1 + width * 4
  const rows = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y++) {
    const row = y * stride
    rows[row] = 0
    for (let x = 0; x < width; x++) {
      const p = row + 1 + x * 4
      rows[p] = r; rows[p + 1] = g; rows[p + 2] = b; rows[p + 3] = 255
    }
  }
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))])
}

/** Generate a small real multi-segment MPEG-TS HLS buffer (solid color video + AAC audio) using the built FFmpeg. */
async function generateRealHlsSegments(
  dir: string,
  colorHex: string,
  freqHz: number,
  width: number,
  height: number,
  segmentCount = 3,
  sar?: string,
): Promise<BufferRoleSnapshot['segments']> {
  await fs.mkdir(dir, { recursive: true })
  const durationSec = segmentCount * 2
  const fps = 10
  const r = Number.parseInt(colorHex.slice(0, 2), 16)
  const g = Number.parseInt(colorHex.slice(2, 4), 16)
  const b = Number.parseInt(colorHex.slice(4, 6), 16)
  const pngPath = path.join(dir, 'solid.png')
  await fs.writeFile(pngPath, makeSolidPng(width, height, r, g, b))

  const testAudioTs = path.join(REPO_ROOT, 'public', 'test-sources', 'commentary-hls', 'seg-000.ts')
  const hasTestAudio = await fs.stat(testAudioTs).then(s => s.isFile(), () => false)
  const playlistPath = path.join(dir, 'src.m3u8')
  const segPattern = path.join(dir, 'segment_0_%09d.ts')

  const args = [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    '-loop', '1', '-framerate', String(fps), '-i', pngPath,
    ...(hasTestAudio ? ['-stream_loop', '-1', '-i', testAudioTs, '-map', '0:v:0', '-map', '1:a:0?'] : ['-map', '0:v:0']),
    '-t', String(durationSec),
    ...(sar ? ['-vf', `setsar=${sar}`] : []),
    '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '24', '-pix_fmt', 'yuv420p',
    '-g', String(fps * 2), '-keyint_min', String(fps * 2), '-sc_threshold', '0',
    ...(hasTestAudio ? ['-c:a', 'aac', '-b:a', '96k', '-ac', '2', '-ar', String(freqHz > 0 ? 48000 : 44100)] : []),
    '-f', 'hls', '-hls_time', '2', '-hls_list_size', '0', '-hls_segment_filename', segPattern,
    playlistPath,
  ]
  await execFileAsync(BUNDLED_FFMPEG, args)
  await fs.rm(pngPath, { force: true })

  const m3u8 = await fs.readFile(playlistPath, 'utf8')
  const lines = m3u8.split(/\r?\n/)
  const segments: Array<{ sequence: number; uri: string; duration: number }> = []
  let nextDur = 2
  let seq = 0
  for (const line of lines) {
    if (line.startsWith('#EXTINF:')) {
      nextDur = Number(line.slice(8).replace(',', '')) || 2
    } else if (line.endsWith('.ts')) {
      segments.push({ sequence: seq++, uri: line.trim(), duration: nextDur })
    }
  }
  return segments
}

class FakeBufferSource implements RecordingBufferSource {
  readonly snapshots = new Map<Role, BufferRoleSnapshot>()
  readonly listeners = new Set<(role: Role, snap: BufferRoleSnapshot | null) => void>()
  readonly leaseEvents: Array<{ type: 'acquire' | 'release'; dir: string; uris: readonly string[] }> = []

  set(role: Role, snap: BufferRoleSnapshot | null): void {
    if (snap) this.snapshots.set(role, snap)
    else this.snapshots.delete(role)
    for (const listener of this.listeners) listener(role, snap)
  }

  snapshot(role: Role): BufferRoleSnapshot | null {
    return this.snapshots.get(role) ?? null
  }

  subscribeSnapshots(listener: (role: Role, snapshot: BufferRoleSnapshot | null) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  acquireFileLease(directory: string, uris: readonly string[]): BufferFileLease {
    this.leaseEvents.push({ type: 'acquire', dir: directory, uris: [...uris] })
    let released = false
    return {
      directory,
      uris,
      release: () => {
        if (released) return
        released = true
        this.leaseEvents.push({ type: 'release', dir: directory, uris: [...uris] })
      },
    }
  }
}

const tempRoots: string[] = []
afterEach(async () => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

describe('RecordingManager & real upgraded FFmpeg export', () => {
  it('migrates legacy v1 capture settings to v2 without losing enabled state or preferences', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fy1sync-rec-v2-'))
    tempRoots.push(root)
    let saved: unknown = { version: 1, enabled: true }
    const capture = new MediaCapture({
      root,
      load: () => saved,
      save: value => { saved = value },
      chooseDestination: async () => null,
      encode: async () => {},
    })
    expect(capture.state().settings).toEqual({
      version: 2,
      enabled: true,
      preferences: DEFAULT_RECORDING_PREFERENCES,
    })
    await capture.configurePreferences({ resolution: '1080p', fps: '60', quality: 'balanced' })
    expect(capture.state().settings.preferences).toMatchObject({
      resolution: '1080p',
      fps: '60',
      quality: 'balanced',
      videoSource: 'official',
      audioSource: 'commentary',
      includeCamera: true,
    })
    // Toggling enabled off and back on must preserve user preferences!
    await capture.configure(false)
    await capture.configure(true)
    expect(capture.state().settings.preferences).toMatchObject({
      resolution: '1080p',
      fps: '60',
      quality: 'balanced',
    })
    await capture.dispose()
  })

  it('pins cached segments under lease, extracts preview frames, and exports both lossless and custom-position rounded camera MP4 with real FFmpeg', async () => {
    if (!await hasPreparedFfmpeg()) return

    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fy1sync-rec-real-'))
    tempRoots.push(root)
    const officialDir = path.join(root, 'buf-official')
    const commentaryDir = path.join(root, 'buf-commentary')
    // Official stream: deep blue (10, 40, 220) 320x180; Commentary stream: bright red (230, 20, 20) 320x180
    const [officialSegs, commentarySegs] = await Promise.all([
      generateRealHlsSegments(officialDir, '0a28dc', 48000, 320, 180, 3),
      generateRealHlsSegments(commentaryDir, 'e61414', 48000, 320, 180, 3),
    ])

    const bufferSource = new FakeBufferSource()
    bufferSource.set('official', {
      role: 'official',
      generation: 'gen-off-1',
      directory: officialDir,
      segments: officialSegs.slice(0, 2),
      nextSequence: 2,
      removedDiscontinuities: 0,
    })
    bufferSource.set('commentary', {
      role: 'commentary',
      generation: 'gen-com-1',
      directory: commentaryDir,
      segments: commentarySegs.slice(0, 2),
      nextSequence: 2,
      removedDiscontinuities: 0,
    })

    const outComposite = path.join(root, 'exported-composite.mp4')
    const outLossless = path.join(root, 'exported-lossless.mp4')
    let nextDest: string | null = outComposite

    const manager = new RecordingManager({
      root,
      bufferSource,
      ffmpegPath: async () => BUNDLED_FFMPEG,
      ffprobePath: async () => BUNDLED_FFPROBE,
      chooseDestination: async () => nextDest,
      saveFileAtomically,
      isCaptureEnabled: () => true,
      isShuttingDown: () => false,
      hasOtherActiveCapture: () => false,
      getPreferences: () => ({ ...DEFAULT_RECORDING_PREFERENCES }),
    })

    // 1. Start cache recording & feed an additional segment mid-recording
    const started = await manager.startRecording({
      anchors: {
        official: { generation: 'gen-off-1', sequence: 0, inSegmentOffset: 0.4, cc: 0 },
        commentary: { generation: 'gen-com-1', sequence: 0, inSegmentOffset: 0.2, cc: 0 },
      },
      cameraCrop: { x: 0.5, y: 0.5, w: 0.5, h: 0.5 },
      cameraWindow: { x: 0.02, y: 0.7, width: 0.25, radius: 8, border: 2 },
    }, 10)

    expect(started.phase).toBe('recording')
    expect(started.videoRole).toBe('official')
    expect(started.audioRole).toBe('commentary')
    expect(started.cameraAvailable).toBe(true)

    bufferSource.set('official', {
      role: 'official',
      generation: 'gen-off-1',
      directory: officialDir,
      segments: officialSegs,
      nextSequence: officialSegs.length,
      removedDiscontinuities: 0,
    })
    bufferSource.set('commentary', {
      role: 'commentary',
      generation: 'gen-com-1',
      directory: commentaryDir,
      segments: commentarySegs,
      nextSequence: commentarySegs.length,
      removedDiscontinuities: 0,
    })

    // 2. Stop recording -> transitions to ready with probed metadata & released leases
    const ready = await manager.stopRecording({
      id: started.id,
      anchors: {
        official: { generation: 'gen-off-1', sequence: 2, inSegmentOffset: 1.0, cc: 0 },
        commentary: { generation: 'gen-com-1', sequence: 2, inSegmentOffset: 0.8, cc: 0 },
      },
    }, 10)
    expect(ready.phase).toBe('ready')
    expect(ready.durationSeconds).toBeGreaterThan(3.5)
    expect(ready.videoProbe?.width).toBe(320)
    expect(ready.videoProbe?.height).toBe(180)
    // Verify every acquired lease was released
    const acquiredCount = bufferSource.leaseEvents.filter(e => e.type === 'acquire').length
    const releasedCount = bufferSource.leaseEvents.filter(e => e.type === 'release').length
    expect(acquiredCount).toBeGreaterThan(0)
    expect(releasedCount).toBe(acquiredCount)

    // 3. Extract on-demand preview frames for both main video and cropped camera
    const preview = await manager.getPreviewFrames(ready.id, 1.0, 10)
    expect(preview.main.width).toBe(320)
    expect(preview.main.height).toBe(180)
    expect(preview.main.rgba.byteLength).toBe(320 * 180 * 4)
    expect(preview.camera).not.toBeNull()
    expect(preview.camera!.width).toBe(160)
    expect(preview.camera!.height).toBe(90)

    // 4. Export with CUSTOM camera position moved to TOP-RIGHT corner with NON-ZERO rounded corners AND border!
    // At 320x180, radius=36 -> radiusPx=6, border=8 -> borderPx=1 (forces both mask AND border PNG filter inputs).
    const compositeRes = await manager.exportRecording(ready.id, {
      quality: 'balanced',
      resolution: 'source',
      fps: 'source',
      camera: { enabled: true, x: 0.65, y: 0.05, width: 0.3, radius: 36, border: 8 },
    }, 10)
    expect(compositeRes).toMatchObject({ status: 'saved', path: outComposite, lossless: false })

    const compositeProbe = await probeLocalMedia(BUNDLED_FFPROBE, outComposite)
    expect(compositeProbe.videoCodec).toBe('h264')
    expect(compositeProbe.width).toBe(320)
    expect(compositeProbe.height).toBe(180)
    expect(compositeProbe.durationSeconds).toBeGreaterThan(3.0)

    // Decode frames at BOTH early (0.2s) AND late (2.6s, well past frame 0!) timestamps to prove:
    // - Static 1-frame border PNG does NOT truncate the camera stream (shortest=0)
    // - Top-left (20, 20) stays official blue (B > R + 100)
    // - Top-right camera interior (256, 36) stays commentary red (R > B + 100)
    // - Outer top-left corner of the rounded camera box (208, 8) shows official blue through rounded alpha mask!
    for (const seekSeconds of [0.2, 2.6]) {
      const decoded = await extractPreviewFrame({
        ffmpegPath: BUNDLED_FFMPEG,
        playlistPath: outComposite,
        seekSeconds,
        sourceWidth: 320,
        sourceHeight: 180,
        maxWidth: 320,
      })
      const px = (x: number, y: number) => {
        const idx = (y * decoded.width + x) * 4
        return { r: decoded.rgba[idx]!, g: decoded.rgba[idx + 1]!, b: decoded.rgba[idx + 2]! }
      }
      const mainBg = px(20, 20)
      const camCenter = px(256, 36)
      const camOuterCorner = px(208, 8)
      expect(mainBg.b, `mainBg blue at t=${seekSeconds}s`).toBeGreaterThan(mainBg.r + 100)
      expect(camCenter.r, `camCenter red at t=${seekSeconds}s`).toBeGreaterThan(camCenter.b + 100)
      expect(camOuterCorner.b, `rounded corner alpha blue at t=${seekSeconds}s`).toBeGreaterThan(camOuterCorner.r + 60)
    }

    // 5. Instant Replay Clip with mid-segment tail trim (end at seq 2 + 1.5s out of 6.0s -> must be 5.5s, NOT 6.0s!)
    nextDest = outLossless
    const clip = await manager.createReplayClip({
      seconds: 30,
      anchors: {
        official: { generation: 'gen-off-1', sequence: 2, inSegmentOffset: 1.5, cc: 0 },
        commentary: { generation: 'gen-com-1', sequence: 2, inSegmentOffset: 1.5, cc: 0 },
      },
      cameraCrop: { x: 0.5, y: 0.5, w: 0.5, h: 0.5 },
    }, 10)
    expect(clip.phase).toBe('ready')
    expect(clip.mode).toBe('replay-clip')
    expect(clip.durationSeconds).toBeCloseTo(5.5, 1)
    expect(clip.notice).toContain('当前回看缓存不足')

    const losslessRes = await manager.exportRecording(clip.id, {
      quality: 'high',
      resolution: 'source',
      fps: 'source',
      camera: { enabled: false, x: 0.02, y: 0.7, width: 0.25, radius: 8, border: 2 },
    }, 10)
    expect(losslessRes).toMatchObject({ status: 'saved', path: outLossless, lossless: true })
    const losslessProbe = await probeLocalMedia(BUNDLED_FFPROBE, outLossless)
    expect(losslessProbe.videoCodec).toBe('h264')
    expect(losslessProbe.width).toBe(320)
    expect(losslessProbe.height).toBe(180)
    expect(losslessProbe.durationSeconds).toBeGreaterThan(5.2)
    expect(losslessProbe.durationSeconds).toBeLessThanOrEqual(5.65)

    await manager.dispose()
  }, 60_000)

  it('keeps raw recording ready when save dialog is cancelled and auto-finalizes on discontinuity', async () => {
    if (!await hasPreparedFfmpeg()) return

    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fy1sync-rec-edge-'))
    tempRoots.push(root)
    const officialDir = path.join(root, 'buf-official')
    const officialSegs = await generateRealHlsSegments(officialDir, '1188aa', 48000, 320, 180, 3)

    const bufferSource = new FakeBufferSource()
    bufferSource.set('official', {
      role: 'official',
      generation: 'gen-1',
      directory: officialDir,
      segments: officialSegs.slice(0, 2),
      nextSequence: 2,
      removedDiscontinuities: 0,
    })

    const outPath = path.join(root, 'retry-saved.mp4')
    let dialogResult: string | null = null

    const manager = new RecordingManager({
      root,
      bufferSource,
      ffmpegPath: async () => BUNDLED_FFMPEG,
      ffprobePath: async () => BUNDLED_FFPROBE,
      chooseDestination: async () => dialogResult,
      saveFileAtomically,
      isCaptureEnabled: () => true,
      isShuttingDown: () => false,
      hasOtherActiveCapture: () => false,
      getPreferences: () => ({ ...DEFAULT_RECORDING_PREFERENCES }),
    })

    const started = await manager.startRecording({
      anchors: { official: { generation: 'gen-1', sequence: 0, inSegmentOffset: 0, cc: 0 } },
    }, 10)
    expect(started.phase).toBe('recording')

    // Trigger a discontinuity on segment 2 -> manager must auto-finalize into `ready` preserving segments 0..1!
    bufferSource.set('official', {
      role: 'official',
      generation: 'gen-1',
      directory: officialDir,
      segments: [
        officialSegs[0]!,
        officialSegs[1]!,
        { ...officialSegs[2]!, discontinuity: true },
      ],
      nextSequence: 3,
      removedDiscontinuities: 0,
    })

    // Wait briefly for auto-finalize
    for (let i = 0; i < 40 && manager.view()?.phase !== 'ready'; i++) {
      await new Promise(r => setTimeout(r, 50))
    }
    const afterBreak = manager.view()
    expect(afterBreak?.phase).toBe('ready')
    expect(afterBreak?.notice).toContain('断流')

    // First export attempt cancels save dialog -> job MUST remain ready for retry!
    const cancelled = await manager.exportRecording(afterBreak!.id, {
      quality: 'high',
      resolution: 'source',
      fps: 'source',
      camera: { enabled: false, x: 0.02, y: 0.7, width: 0.22, radius: 10, border: 2 },
    }, 10)
    expect(cancelled.status).toBe('cancelled')
    expect(manager.view()?.phase).toBe('ready')

    // Second attempt saves cleanly
    dialogResult = outPath
    const saved = await manager.exportRecording(afterBreak!.id, {
      quality: 'high',
      resolution: 'source',
      fps: 'source',
      camera: { enabled: false, x: 0.02, y: 0.7, width: 0.22, radius: 10, border: 2 },
    }, 10)
    expect(saved).toMatchObject({ status: 'saved', path: outPath, lossless: true })
    expect(manager.view()).toBeNull()
    await manager.dispose()
  }, 45_000)

  it('defers BufferManager directory retirement while a file lease is held and removes once released', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fy1sync-lease-'))
    tempRoots.push(root)
    const removed: string[] = []
    const mgr = new BufferManager({
      userDataDir: root,
      removeDir: async (dir) => { removed.push(path.resolve(dir)) },
    })
    const targetDir = path.resolve(root, 'fake-gen')
    const lease = mgr.acquireFileLease(targetDir, ['segment_0_000000001.m4s', 'init_0.mp4'])
    // Invoke private removeDirectorySafe via typed test access to verify lease deferral deterministically.
    await (mgr as unknown as { removeDirectorySafe(dir: string, bestEffort: boolean, deferOnBusy?: boolean): Promise<void> })
      .removeDirectorySafe(targetDir, true, true)
    expect(removed).toEqual([])
    lease.release()
    await new Promise(r => setTimeout(r, 20))
    expect(removed).toContain(targetDir)
    await mgr.dispose()
  })

  it('cancels in-flight startRecording on immediate cancelAll and releaseSender without leaking job, subscriptions, or temp dirs', async () => {
    if (!await hasPreparedFfmpeg()) return

    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fy1sync-rec-race-'))
    tempRoots.push(root)
    const officialDir = path.join(root, 'buf-official')
    const officialSegs = await generateRealHlsSegments(officialDir, '1144cc', 48000, 320, 180, 2)

    const bufferSource = new FakeBufferSource()
    bufferSource.set('official', {
      role: 'official',
      generation: 'gen-race',
      directory: officialDir,
      segments: officialSegs,
      nextSequence: officialSegs.length,
      removedDiscontinuities: 0,
    })

    let enabled = true
    const manager = new RecordingManager({
      root,
      bufferSource,
      ffmpegPath: async () => BUNDLED_FFMPEG,
      ffprobePath: async () => BUNDLED_FFPROBE,
      chooseDestination: async () => null,
      saveFileAtomically,
      isCaptureEnabled: () => enabled,
      isShuttingDown: () => false,
      hasOtherActiveCapture: () => false,
      getPreferences: () => ({ ...DEFAULT_RECORDING_PREFERENCES }),
    })

    // Case 1: disable & cancelAll immediately while startRecording is awaiting disk check / mkdir
    const startP1 = manager.startRecording({
      anchors: { official: { generation: 'gen-race', sequence: 0, inSegmentOffset: 0, cc: 0 } },
    }, 42)
    expect(manager.hasActiveWork()).toBe(true)
    enabled = false
    const cancelled1 = await manager.cancelAll()
    expect(cancelled1).toBe(true)
    await expect(startP1).rejects.toMatchObject({ code: 'cancelled' })
    expect(manager.view()).toBeNull()
    expect(manager.hasActiveWork()).toBe(false)
    expect(bufferSource.listeners.size).toBe(0)

    // Case 2: releaseSender immediately while startRecording is awaiting startup I/O
    enabled = true
    const startP2 = manager.startRecording({
      anchors: { official: { generation: 'gen-race', sequence: 0, inSegmentOffset: 0, cc: 0 } },
    }, 99)
    expect(manager.hasActiveWork()).toBe(true)
    const released = await manager.releaseSender(99)
    expect(released).toBe(true)
    await expect(startP2).rejects.toMatchObject({ code: 'cancelled' })
    expect(manager.view()).toBeNull()
    expect(manager.hasActiveWork()).toBe(false)
    expect(bufferSource.listeners.size).toBe(0)

    const leftover = await fs.readdir(path.join(root, 'recording-jobs')).catch(() => [])
    expect(leftover).toEqual([])
    await manager.dispose()
  })

  it('retries transient segment copy errors and auto-finalizes with contiguous prefix + notice on persistent segment read failure', async () => {
    if (!await hasPreparedFfmpeg()) return

    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fy1sync-rec-ebusy-'))
    tempRoots.push(root)
    const officialDir = path.join(root, 'buf-official')
    const officialSegs = await generateRealHlsSegments(officialDir, '22aa55', 48000, 320, 180, 3)

    const bufferSource = new FakeBufferSource()
    bufferSource.set('official', {
      role: 'official',
      generation: 'gen-ebusy',
      directory: officialDir,
      segments: [officialSegs[0]!],
      nextSequence: 1,
      removedDiscontinuities: 0,
    })

    const manager = new RecordingManager({
      root,
      bufferSource,
      ffmpegPath: async () => BUNDLED_FFMPEG,
      ffprobePath: async () => BUNDLED_FFPROBE,
      chooseDestination: async () => null,
      saveFileAtomically,
      isCaptureEnabled: () => true,
      isShuttingDown: () => false,
      hasOtherActiveCapture: () => false,
      getPreferences: () => ({ ...DEFAULT_RECORDING_PREFERENCES }),
    })

    const started = await manager.startRecording({
      anchors: { official: { generation: 'gen-ebusy', sequence: 0, inSegmentOffset: 0, cc: 0 } },
    }, 10)
    expect(started.phase).toBe('recording')

    // Wait for segment 0 to finish copying before breaking segment 1
    for (let i = 0; i < 40 && (manager.view()?.durationSeconds ?? 0) < 1.5; i++) {
      await new Promise(r => setTimeout(r, 30))
    }

    // Delete segment 1 on disk while leaving segment 2 intact -> persistent ENOENT on seq 1!
    await fs.rm(path.join(officialDir, officialSegs[1]!.uri), { force: true })
    bufferSource.set('official', {
      role: 'official',
      generation: 'gen-ebusy',
      directory: officialDir,
      segments: officialSegs,
      nextSequence: 3,
      removedDiscontinuities: 0,
    })

    for (let i = 0; i < 60 && manager.view()?.phase !== 'ready'; i++) {
      await new Promise(r => setTimeout(r, 50))
    }

    const ready = manager.view()
    expect(ready?.phase).toBe('ready')
    expect(ready?.notice).toContain('缓存分段读取失败')
    // Must contain ONLY contiguous prefix [seq 0] (~2.0s), NOT [seq 0, seq 2] (~4.0s)!
    expect(ready!.durationSeconds).toBeGreaterThan(1.5)
    expect(ready!.durationSeconds).toBeLessThan(2.4)
    await manager.dispose()
  }, 45_000)

  it('scales non-square SAR camera preview frames to square display aspect matching export geometry', async () => {
    if (!await hasPreparedFfmpeg()) return

    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fy1sync-rec-sar-'))
    tempRoots.push(root)
    const officialDir = path.join(root, 'buf-official')
    const commentaryDir = path.join(root, 'buf-commentary')
    // Commentary is anamorphic 720x576 with SAR 64:45 -> display aspect 16:9 (1024x576), NOT 5:4!
    const [officialSegs, commentarySegs] = await Promise.all([
      generateRealHlsSegments(officialDir, '1144dd', 48000, 640, 360, 2),
      generateRealHlsSegments(commentaryDir, 'dd2222', 48000, 720, 576, 2, '64/45'),
    ])

    const bufferSource = new FakeBufferSource()
    bufferSource.set('official', {
      role: 'official',
      generation: 'gen-off-sar',
      directory: officialDir,
      segments: officialSegs,
      nextSequence: officialSegs.length,
      removedDiscontinuities: 0,
    })
    bufferSource.set('commentary', {
      role: 'commentary',
      generation: 'gen-com-sar',
      directory: commentaryDir,
      segments: commentarySegs,
      nextSequence: commentarySegs.length,
      removedDiscontinuities: 0,
    })

    const manager = new RecordingManager({
      root,
      bufferSource,
      ffmpegPath: async () => BUNDLED_FFMPEG,
      ffprobePath: async () => BUNDLED_FFPROBE,
      chooseDestination: async () => null,
      saveFileAtomically,
      isCaptureEnabled: () => true,
      isShuttingDown: () => false,
      hasOtherActiveCapture: () => false,
      getPreferences: () => ({ ...DEFAULT_RECORDING_PREFERENCES }),
    })

    const started = await manager.startRecording({
      anchors: {
        official: { generation: 'gen-off-sar', sequence: 0, inSegmentOffset: 0, cc: 0 },
        commentary: { generation: 'gen-com-sar', sequence: 0, inSegmentOffset: 0, cc: 0 },
      },
      cameraCrop: { x: 0, y: 0, w: 1, h: 1 },
    }, 10)
    const ready = await manager.stopRecording({
      id: started.id,
      anchors: {
        official: { generation: 'gen-off-sar', sequence: 1, inSegmentOffset: 1.0, cc: 0 },
        commentary: { generation: 'gen-com-sar', sequence: 1, inSegmentOffset: 1.0, cc: 0 },
      },
    }, 10)
    expect(ready.commentaryProbe?.sar).toBeCloseTo(64 / 45, 2)

    const preview = await manager.getPreviewFrames(ready.id, 0.5, 10)
    expect(preview.camera).not.toBeNull()
    const aspect = preview.camera!.width / preview.camera!.height
    // Must match 16:9 (~1.778), NOT raw 720/576 (1.25)!
    expect(aspect).toBeCloseTo(16 / 9, 1)
    expect(preview.camera!.width).toBe(480)
    expect(preview.camera!.height).toBe(270)
    await manager.dispose()
  }, 45_000)

  it('cancels in-flight createReplayClip without leftover directories, releases leases on directory error, avoids leaked listeners on startup generation switch, and surfaces notice on stop-time copy failure', async () => {
    if (!await hasPreparedFfmpeg()) return

    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fy1sync-rec-p2-'))
    tempRoots.push(root)
    const officialDir = path.join(root, 'buf-official')
    const officialSegs = await generateRealHlsSegments(officialDir, '2255cc', 48000, 320, 180, 3)

    // 1. Cancel createReplayClip via releaseSender mid-flight -> zero leftover dirs & balanced leases
    const buf1 = new FakeBufferSource()
    buf1.set('official', {
      role: 'official',
      generation: 'gen-1',
      directory: officialDir,
      segments: officialSegs,
      nextSequence: 3,
      removedDiscontinuities: 0,
    })
    const mgr1 = new RecordingManager({
      root,
      bufferSource: buf1,
      ffmpegPath: async () => BUNDLED_FFMPEG,
      ffprobePath: async () => BUNDLED_FFPROBE,
      chooseDestination: async () => null,
      saveFileAtomically,
      isCaptureEnabled: () => true,
      isShuttingDown: () => false,
      hasOtherActiveCapture: () => false,
      getPreferences: () => ({ ...DEFAULT_RECORDING_PREFERENCES }),
    })
    const replayP = mgr1.createReplayClip({
      seconds: 30,
      anchors: { official: { generation: 'gen-1', sequence: 2, inSegmentOffset: 1.0, cc: 0 } },
    }, 77)
    const released = await mgr1.releaseSender(77)
    expect(released).toBe(true)
    await expect(replayP).rejects.toMatchObject({ code: 'cancelled' })
    expect(mgr1.view()).toBeNull()
    expect(mgr1.hasActiveWork()).toBe(false)
    expect(buf1.leaseEvents.filter(e => e.type === 'acquire').length).toBe(
      buf1.leaseEvents.filter(e => e.type === 'release').length,
    )
    expect(await fs.readdir(path.join(root, 'recording-jobs')).catch(() => [])).toEqual([])
    await mgr1.dispose()

    // 2. Directory creation failure (recording-jobs blocked by a regular file) must release acquired leases!
    const blockedRoot = path.join(root, 'blocked-root')
    await fs.mkdir(blockedRoot, { recursive: true })
    await fs.writeFile(path.join(blockedRoot, 'recording-jobs'), 'not-a-directory')
    const buf2 = new FakeBufferSource()
    buf2.set('official', {
      role: 'official',
      generation: 'gen-2',
      directory: officialDir,
      segments: officialSegs,
      nextSequence: 3,
      removedDiscontinuities: 0,
    })
    const mgr2 = new RecordingManager({
      root: blockedRoot,
      bufferSource: buf2,
      ffmpegPath: async () => BUNDLED_FFMPEG,
      ffprobePath: async () => BUNDLED_FFPROBE,
      chooseDestination: async () => null,
      saveFileAtomically,
      isCaptureEnabled: () => true,
      isShuttingDown: () => false,
      hasOtherActiveCapture: () => false,
      getPreferences: () => ({ ...DEFAULT_RECORDING_PREFERENCES }),
    })
    await expect(mgr2.startRecording({
      anchors: { official: { generation: 'gen-2', sequence: 0, inSegmentOffset: 0, cc: 0 } },
    }, 10)).rejects.toThrow()
    expect(buf2.leaseEvents.filter(e => e.type === 'acquire').length).toBe(1)
    expect(buf2.leaseEvents.filter(e => e.type === 'release').length).toBe(1)
    expect(mgr2.hasActiveWork()).toBe(false)
    await expect(mgr2.createReplayClip({
      seconds: 30,
      anchors: { official: { generation: 'gen-2', sequence: 2, inSegmentOffset: 1.0, cc: 0 } },
    }, 10)).rejects.toThrow()
    expect(buf2.leaseEvents.filter(e => e.type === 'acquire').length).toBe(2)
    expect(buf2.leaseEvents.filter(e => e.type === 'release').length).toBe(2)
    expect(mgr2.hasActiveWork()).toBe(false)
    await mgr2.dispose()

    // 3. Generation switch during startRecording startup must NOT leak a snapshot listener after auto-finalize!
    const root3 = path.join(root, 'gen-switch-root')
    await fs.mkdir(root3, { recursive: true })
    let snapshotReads = 0
    const buf3 = new FakeBufferSource()
    const origSnap: BufferRoleSnapshot = {
      role: 'official',
      generation: 'gen-old',
      directory: officialDir,
      segments: officialSegs.slice(0, 2),
      nextSequence: 2,
      removedDiscontinuities: 0,
    }
    const switchedSnap: BufferRoleSnapshot = {
      ...origSnap,
      generation: 'gen-new',
    }
    const switchingSource: RecordingBufferSource = {
      snapshot: (role) => {
        if (role !== 'official') return null
        snapshotReads += 1
        // 1st read: resolveCaptureRoles sees gen-old; 2nd read (after mkdir): switched to gen-new!
        return snapshotReads === 1 ? origSnap : switchedSnap
      },
      subscribeSnapshots: (listener) => buf3.subscribeSnapshots(listener),
      acquireFileLease: (dir, uris) => buf3.acquireFileLease(dir, uris),
    }
    const mgr3 = new RecordingManager({
      root: root3,
      bufferSource: switchingSource,
      ffmpegPath: async () => BUNDLED_FFMPEG,
      ffprobePath: async () => BUNDLED_FFPROBE,
      chooseDestination: async () => null,
      saveFileAtomically,
      isCaptureEnabled: () => true,
      isShuttingDown: () => false,
      hasOtherActiveCapture: () => false,
      getPreferences: () => ({ ...DEFAULT_RECORDING_PREFERENCES }),
    })
    await mgr3.startRecording({
      anchors: { official: { generation: 'gen-old', sequence: 0, inSegmentOffset: 0, cc: 0 } },
    }, 10)
    for (let i = 0; i < 60 && mgr3.view()?.phase !== 'ready'; i++) {
      await new Promise(r => setTimeout(r, 40))
    }
    expect(mgr3.view()?.phase).toBe('ready')
    expect(mgr3.view()?.notice).toContain('切换')
    expect(buf3.listeners.size).toBe(0)
    await mgr3.dispose()

    // 4. Segment copy failure during manual stopRecording (phase === 'finalizing') must populate notice!
    const root4 = path.join(root, 'stop-fail-root')
    await fs.mkdir(root4, { recursive: true })
    const buf4Dir = path.join(root, 'buf-stop-fail')
    const stopSegs = await generateRealHlsSegments(buf4Dir, '33aa77', 48000, 320, 180, 3)
    const buf4 = new FakeBufferSource()
    buf4.set('official', {
      role: 'official',
      generation: 'gen-stop',
      directory: buf4Dir,
      segments: [stopSegs[0]!],
      nextSequence: 1,
      removedDiscontinuities: 0,
    })
    const mgr4 = new RecordingManager({
      root: root4,
      bufferSource: buf4,
      ffmpegPath: async () => BUNDLED_FFMPEG,
      ffprobePath: async () => BUNDLED_FFPROBE,
      chooseDestination: async () => null,
      saveFileAtomically,
      isCaptureEnabled: () => true,
      isShuttingDown: () => false,
      hasOtherActiveCapture: () => false,
      getPreferences: () => ({ ...DEFAULT_RECORDING_PREFERENCES }),
    })
    const rec4 = await mgr4.startRecording({
      anchors: { official: { generation: 'gen-stop', sequence: 0, inSegmentOffset: 0, cc: 0 } },
    }, 10)
    for (let i = 0; i < 40 && (mgr4.view()?.durationSeconds ?? 0) < 1.5; i++) {
      await new Promise(r => setTimeout(r, 30))
    }
    // Remove segment 1, then call stopRecording waiting for segment 1 to seal, then publish missing segment 1!
    await fs.rm(path.join(buf4Dir, stopSegs[1]!.uri), { force: true })
    const stopP = mgr4.stopRecording({
      id: rec4.id,
      anchors: { official: { generation: 'gen-stop', sequence: 1, inSegmentOffset: 1.0, cc: 0 } },
    }, 10)
    buf4.set('official', {
      role: 'official',
      generation: 'gen-stop',
      directory: buf4Dir,
      segments: stopSegs.slice(0, 2),
      nextSequence: 2,
      removedDiscontinuities: 0,
    })
    const stopped4 = await stopP
    expect(stopped4.phase).toBe('ready')
    expect(stopped4.notice).toContain('缓存分段读取失败')
    expect(stopped4.durationSeconds).toBeGreaterThan(1.5)
    expect(stopped4.durationSeconds).toBeLessThan(2.4)
    await mgr4.dispose()
  }, 45_000)
})
