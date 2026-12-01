import { execFileSync, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { BufferManager } from '../bufferManager'
import { planCastAlignment, type CastRoleAnchor, type NegativeOffsetStrategy } from './castAnchor'
import { CastMuxer, type CastRebuildReason } from './castMuxer'

const repoRoot = fileURLToPath(new URL('../../', import.meta.url))
const bundledFfmpeg = process.env.STREAM_SYNC_FFMPEG?.trim()
  || path.join(repoRoot, '.packaging', 'tools', 'ffmpeg', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')
const bundledFfprobe = process.env.STREAM_SYNC_FFPROBE?.trim()
  || path.join(repoRoot, '.packaging', 'tools', 'ffmpeg', process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe')
const fixtureFfmpeg = process.env.STREAM_SYNC_FIXTURE_FFMPEG?.trim() || 'ffmpeg'

function toolAvailable(tool: string): boolean {
  try {
    execFileSync(tool, ['-version'], { stdio: 'ignore', windowsHide: true, timeout: 10_000 })
    return true
  } catch {
    return false
  }
}

const hasTools = [bundledFfmpeg, bundledFfprobe, fixtureFfmpeg].every(toolAvailable)
const stage1Enabled = process.env.STREAM_SYNC_CAST_STAGE1 === '1' && hasTools

/**
 * Aperiodic beat timestamps (in true event seconds). Every consecutive interval is distinct
 * (`1.1, 1.4, 1.7, 2.1, 2.5, 1.3, 1.9, 2.3, 1.6, 2.7, 1.2, 2.0, 2.6`), so any whole-segment
 * slip (e.g. ±2s) immediately breaks interval matching instead of wrapping around mod 1s.
 */
const BEATS = [1.0, 2.1, 3.5, 5.2, 7.3, 9.8, 11.1, 13.0, 15.3, 16.9, 19.6, 20.8, 22.8, 25.4]
const PULSE_DURATION = 0.05 // 50ms = 3 frames at 60fps
const DURATION_SECONDS = 32
const FPS = 60
const SAMPLE_RATE = 48_000

function betweenExpr(delaySeconds: number, beats = BEATS, shiftInput = 0): string {
  return beats
    .map(beat => {
      const start = (beat + delaySeconds - shiftInput).toFixed(4)
      const end = (beat + delaySeconds - shiftInput + PULSE_DURATION).toFixed(4)
      return `between(t,${start},${end})`
    })
    .join('+')
}

function runTool(tool: string, args: string[], cwd: string): Buffer {
  const result = spawnSync(tool, args, { cwd, windowsHide: true, timeout: 60_000, maxBuffer: 128 * 1024 * 1024 })
  if (result.status !== 0) {
    throw new Error(`${path.basename(tool)} failed (${result.status}): ${result.stderr?.toString() ?? ''}`)
  }
  return result.stdout
}

/**
 * Generate a beat/pulse MP4 source where visual flash frames and 1kHz 50ms audio bursts
 * happen at the exact same timestamps `beat + delaySeconds`.
 */
function generateBeatMedia(
  outPath: string,
  delaySeconds: number,
  videoCodec: 'h264' | 'hevc' | 'vp9',
  duration = DURATION_SECONDS,
  shiftInput = 0,
): void {
  const dir = path.dirname(outPath)
  const vExpr = betweenExpr(delaySeconds, BEATS, shiftInput)
  const aExpr = betweenExpr(delaySeconds, BEATS, shiftInput)
  const videoArgs = videoCodec === 'h264'
    ? ['-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-pix_fmt', 'yuv420p', '-g', String(FPS), '-keyint_min', String(FPS), '-sc_threshold', '0']
    : videoCodec === 'hevc'
      ? ['-c:v', 'libx265', '-preset', 'ultrafast', '-x265-params', `log-level=error:keyint=${FPS}:min-keyint=${FPS}:scenecut=0:bframes=0`, '-pix_fmt', 'yuv420p', '-tag:v', 'hvc1']
      : ['-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8', '-g', String(FPS), '-keyint_min', String(FPS), '-pix_fmt', 'yuv420p']

  runTool(fixtureFfmpeg, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', `color=c=black:s=320x180:d=${duration}:r=${FPS}`,
    '-f', 'lavfi', '-i', `aevalsrc=exprs='0.8*sin(2*PI*1000*t)*min(1\\,${aExpr})':s=${SAMPLE_RATE}:d=${duration}`,
    '-vf', `drawbox=x=0:y=0:w=320:h=180:color=white@1:t=fill:enable='${vExpr}'`,
    ...videoArgs,
    '-c:a', 'aac', '-b:a', '128k', '-ac', '1', '-ar', String(SAMPLE_RATE),
    ...(videoCodec === 'vp9' ? ['-movflags', 'frag_keyframe+empty_moov+default_base_moof'] : ['-movflags', '+faststart']),
    outPath,
  ], dir)
}

interface SyncMeasurement {
  matchedBeats: number
  videoOnsets: number[]
  audioOnsets: number[]
  perBeatOffsetsMs: number[]
  meanOffsetMs: number
  maxAbsOffsetMs: number
  maxIntervalErrorMs: number
}

/**
 * Content-level decoded A/V sync measurement on a cast HLS playlist or assembled TS file.
 * Decodes video frames to grayscale luma + per-frame PTS, and audio to 48kHz f32le PCM +
 * first audio PTS (with PTS continuity check), then aligns visual flash rising edges with
 * 1kHz audio burst rising edges on the same presentation clock.
 */
function measureDecodedBeatSync(mediaPath: string): SyncMeasurement {
  const cwd = path.dirname(mediaPath)
  const vPtsText = runTool(bundledFfprobe, [
    '-v', 'error',
    '-select_streams', 'v:0',
    '-show_entries', 'frame=best_effort_timestamp_time',
    '-of', 'csv=p=0',
    mediaPath,
  ], cwd).toString('utf8')
  const videoPts = vPtsText.trim().split(/\r?\n/).map(Number).filter(Number.isFinite)

  const rawVideo = runTool(fixtureFfmpeg, [
    '-hide_banner', '-loglevel', 'error',
    '-i', mediaPath,
    '-map', '0:v:0',
    '-vf', 'scale=16:9,format=gray',
    '-vsync', '0',
    '-f', 'rawvideo',
    'pipe:1',
  ], cwd)

  const frameSize = 16 * 9
  const frameCount = Math.min(videoPts.length, Math.floor(rawVideo.length / frameSize))
  const videoOnsets: number[] = []
  let prevBright = false
  for (let i = 0; i < frameCount; i++) {
    let sum = 0
    const base = i * frameSize
    for (let j = 0; j < frameSize; j++) sum += rawVideo[base + j]!
    const mean = sum / frameSize
    const bright = mean > 100
    if (bright && !prevBright) {
      const pts = videoPts[i]!
      if (videoOnsets.length === 0 || pts - videoOnsets.at(-1)! > 0.3) {
        videoOnsets.push(pts)
      }
    }
    prevBright = bright
  }

  const aPtsText = runTool(bundledFfprobe, [
    '-v', 'error',
    '-select_streams', 'a:0',
    '-show_entries', 'frame=best_effort_timestamp_time',
    '-of', 'csv=p=0',
    mediaPath,
  ], cwd).toString('utf8')
  const audioPts = aPtsText.trim().split(/\r?\n/).map(Number).filter(Number.isFinite)
  if (audioPts.length === 0) throw new Error(`no decoded audio frames in ${mediaPath}`)
  const firstAudioPts = audioPts[0]!

  const rawAudio = runTool(fixtureFfmpeg, [
    '-hide_banner', '-loglevel', 'error',
    '-i', mediaPath,
    '-map', '0:a:0',
    '-ac', '1',
    '-ar', String(SAMPLE_RATE),
    '-f', 'f32le',
    'pipe:1',
  ], cwd)
  const samples = new Float32Array(rawAudio.buffer, rawAudio.byteOffset, Math.floor(rawAudio.byteLength / 4))
  const windowSamples = Math.round(SAMPLE_RATE * 0.002) // 2ms energy window
  const audioOnsets: number[] = []
  let prevActive = false
  for (let idx = 0; idx + windowSamples <= samples.length; idx += windowSamples) {
    let energy = 0
    for (let k = 0; k < windowSamples; k++) {
      const s = samples[idx + k]!
      energy += s * s
    }
    const rms = Math.sqrt(energy / windowSamples)
    const active = rms > 0.1
    if (active && !prevActive) {
      const t = firstAudioPts + idx / SAMPLE_RATE
      if (audioOnsets.length === 0 || t - audioOnsets.at(-1)! > 0.3) {
        audioOnsets.push(t)
      }
    }
    prevActive = active
  }

  // Match each video onset to the nearest audio onset within ±0.5s
  const matchedPairs: Array<{ v: number; a: number; diffMs: number }> = []
  for (const v of videoOnsets) {
    let bestA: number | null = null
    let bestAbs = Infinity
    for (const a of audioOnsets) {
      const abs = Math.abs(a - v)
      if (abs < bestAbs) {
        bestAbs = abs
        bestA = a
      }
    }
    if (bestA !== null && bestAbs <= 0.5) {
      matchedPairs.push({ v, a: bestA, diffMs: Math.round((bestA - v) * 1000 * 10) / 10 })
    }
  }

  // Verify inter-beat intervals match the true aperiodic BEATS schedule (detects any ±2s segment slip)
  let maxIntervalErrorMs = 0
  for (let i = 1; i < matchedPairs.length; i++) {
    const vGap = matchedPairs[i]!.v - matchedPairs[i - 1]!.v
    const aGap = matchedPairs[i]!.a - matchedPairs[i - 1]!.a
    maxIntervalErrorMs = Math.max(maxIntervalErrorMs, Math.abs(aGap - vGap) * 1000)
  }

  const perBeatOffsetsMs = matchedPairs.map(pair => pair.diffMs)
  const meanOffsetMs = perBeatOffsetsMs.length
    ? Math.round((perBeatOffsetsMs.reduce((s, x) => s + x, 0) / perBeatOffsetsMs.length) * 10) / 10
    : Number.NaN
  const maxAbsOffsetMs = perBeatOffsetsMs.length
    ? Math.round(Math.max(...perBeatOffsetsMs.map(Math.abs)) * 10) / 10
    : Number.NaN

  return {
    matchedBeats: matchedPairs.length,
    videoOnsets,
    audioOnsets,
    perBeatOffsetsMs,
    meanOffsetMs,
    maxAbsOffsetMs,
    maxIntervalErrorMs: Math.round(maxIntervalErrorMs * 10) / 10,
  }
}

/**
 * Given a BufferManager snapshot and a true event timestamp `targetMediaTime` inside that
 * role's continuous run, compute the exact `{ sequence, inSegmentOffset }` anchor by summing
 * actual sealed segment durations (matching what hls.js reports via `FRAG_CHANGED` + `currentTime`).
 */
function anchorAtMediaTime(
  snapshot: NonNullable<ReturnType<BufferManager['snapshot']>>,
  targetMediaTime: number,
  startFromSeq?: number,
): CastRoleAnchor {
  let elapsed = 0
  for (const seg of snapshot.segments) {
    if (startFromSeq !== undefined && seg.sequence < startFromSeq) continue
    if (targetMediaTime >= elapsed && targetMediaTime < elapsed + seg.duration) {
      return {
        generation: snapshot.generation,
        sequence: seg.sequence,
        inSegmentOffset: Math.round((targetMediaTime - elapsed) * 1_000_000) / 1_000_000,
        cc: 0,
      }
    }
    elapsed += seg.duration
  }
  throw new Error(`targetMediaTime ${targetMediaTime} outside buffered range (${elapsed}s)`)
}

/**
 * Populate a BufferManager role from a local file using the bundled FFmpeg (non-realtime for
 * deterministic fast buffering, then wait until segments cover `minSeconds`).
 */
async function bufferLocalFile(
  manager: BufferManager,
  role: 'official' | 'commentary',
  filePath: string,
  fmp4: boolean,
  minSeconds: number,
): Promise<NonNullable<ReturnType<BufferManager['snapshot']>>> {
  const fileUrl = new URL(`file:///${filePath.replace(/\\/g, '/')}`).href
  await manager.start(role, async () => ({
    url: fileUrl,
    realtime: true,
    fmp4,
  }))
  const deadline = Date.now() + 45_000
  while (Date.now() < deadline) {
    const snap = manager.snapshot(role)
    const total = snap?.segments.reduce((s, seg) => s + seg.duration, 0) ?? 0
    if (snap && total >= minSeconds) return snap
    await new Promise(resolve => setTimeout(resolve, 150))
  }
  throw new Error(`BufferManager ${role} did not reach ${minSeconds}s in time`)
}

describe.skipIf(!stage1Enabled)('Stage 1 headless cast empirical verification (real bundled FFmpeg + beat/pulse decode)', () => {
  let root = ''
  const reportRows: Array<Record<string, unknown>> = []

  afterAll(async () => {
    if (reportRows.length > 0) {
      console.log('\n=== STAGE 1 EMPIRICAL BEAT/PULSE SYNC REPORT ===')
      console.table(reportRows)
    }
    if (root) await rm(root, { recursive: true, force: true })
  })

  async function runSyncCase(params: {
    name: string
    videoCodec: 'h264' | 'hevc' | 'vp9'
    videoFmp4: boolean
    audioDelaySeconds: number
    officialAnchorTime: number
    negativeOffsetStrategy: NegativeOffsetStrategy
    verifyLiveTs: boolean
  }) {
    if (!root) root = await mkdtemp(path.join(os.tmpdir(), 'fy1-stage1-'))
    const caseDir = path.join(root, params.name.replace(/[^a-z0-9_-]/gi, '_'))
    await mkdir(caseDir, { recursive: true })

    const officialDelay = params.audioDelaySeconds < 0 ? -params.audioDelaySeconds : 0
    const commentaryDelay = params.audioDelaySeconds > 0 ? params.audioDelaySeconds : 0
    const officialFile = path.join(caseDir, 'official.mp4')
    const commentaryFile = path.join(caseDir, 'commentary.mp4')
    generateBeatMedia(officialFile, officialDelay, params.videoCodec)
    generateBeatMedia(commentaryFile, commentaryDelay, 'h264')

    const userDataDir = path.join(caseDir, 'userdata')
    const manager = new BufferManager({
      userDataDir,
      ffmpegPath: bundledFfmpeg,
      pollIntervalMs: 100,
      readySeconds: 4,
      maxReconnects: 0,
    })

    const commentaryAnchorTime = params.officialAnchorTime + params.audioDelaySeconds
    const minOfficialSec = Math.max(22, params.officialAnchorTime + 14)
    const minCommentarySec = Math.max(22, commentaryAnchorTime + 14)

    let muxer: CastMuxer | undefined
    try {
      // Buffer both streams concurrently in realtime using bundled FFmpeg
      const [vSnap, aSnap] = await Promise.all([
        bufferLocalFile(manager, 'official', officialFile, params.videoFmp4, minOfficialSec),
        bufferLocalFile(manager, 'commentary', commentaryFile, false, minCommentarySec),
      ])

      const vAnchor = anchorAtMediaTime(vSnap, params.officialAnchorTime)
      const aAnchor = anchorAtMediaTime(aSnap, commentaryAnchorTime)
      const planRes = planCastAlignment(vSnap, aSnap, vAnchor, aAnchor, {
        negativeOffsetStrategy: params.negativeOffsetStrategy,
      })
      expect(planRes.ok).toBe(true)
      if (!planRes.ok) throw new Error(planRes.reason)

      muxer = new CastMuxer({
        bufferSource: manager,
        castRootDir: path.join(caseDir, 'cast'),
        plan: planRes.plan,
        retainSeconds: 60,
        pollIntervalMs: 100,
        ffmpegPath: bundledFfmpeg,
        ffprobePath: bundledFfprobe,
      })
      const compat = await muxer.start()

      // Let muxer consume at least 6 output segments (~12s of synchronized beats)
      const waitDeadline = Date.now() + 20_000
      while (Date.now() < waitDeadline) {
        if ((muxer.outputSnapshot()?.segments.length ?? 0) >= 6) break
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      await muxer.finishInputs()

      const outSnap = muxer.outputSnapshot()
      expect(outSnap).not.toBeNull()
      expect(outSnap!.segments.length).toBeGreaterThanOrEqual(5)

      // Write an ENDLIST copy of the published playlist so full FFmpeg decodes all segments cleanly
      const publishedText = await readFile(outSnap!.playlistPath, 'utf8')
      const vodPlaylistPath = path.join(outSnap!.directory, 'verify_vod.m3u8')
      await writeFile(vodPlaylistPath, publishedText.trimEnd() + '\n#EXT-X-ENDLIST\n')

      const hlsMetrics = measureDecodedBeatSync(vodPlaylistPath)
      reportRows.push({
        case: params.name,
        endpoint: `HLS (${outSnap!.outputContainer})`,
        codec: `${compat.videoCodec}+${compat.audioCodec}`,
        strategy: planRes.plan.strategyUsed,
        itsoffsetS: planRes.plan.audioItsoffsetSeconds,
        beats: hlsMetrics.matchedBeats,
        meanMs: hlsMetrics.meanOffsetMs,
        maxAbsMs: hlsMetrics.maxAbsOffsetMs,
        maxGapErrMs: hlsMetrics.maxIntervalErrorMs,
      })

      expect(hlsMetrics.matchedBeats).toBeGreaterThanOrEqual(4)
      expect(hlsMetrics.maxAbsOffsetMs).toBeLessThanOrEqual(350)
      expect(hlsMetrics.maxIntervalErrorMs).toBeLessThanOrEqual(100)

      if (params.verifyLiveTs && outSnap!.outputContainer === 'mpegts') {
        expect(compat.supportsTsOutput).toBe(true)
        // Assemble complete sealed TS segments exactly as /live.ts does
        const tsChunks = await Promise.all(outSnap!.segments.slice(1).map(seg => readFile(seg.filePath)))
        const assembledPath = path.join(outSnap!.directory, 'assembled_live.ts')
        await writeFile(assembledPath, Buffer.concat(tsChunks))
        const tsMetrics = measureDecodedBeatSync(assembledPath)
        reportRows.push({
          case: params.name,
          endpoint: 'live.ts (complete segs)',
          codec: `${compat.videoCodec}+${compat.audioCodec}`,
          strategy: planRes.plan.strategyUsed,
          itsoffsetS: planRes.plan.audioItsoffsetSeconds,
          beats: tsMetrics.matchedBeats,
          meanMs: tsMetrics.meanOffsetMs,
          maxAbsMs: tsMetrics.maxAbsOffsetMs,
          maxGapErrMs: tsMetrics.maxIntervalErrorMs,
        })
        expect(tsMetrics.matchedBeats).toBeGreaterThanOrEqual(3)
        expect(tsMetrics.maxAbsOffsetMs).toBeLessThanOrEqual(350)
      }

      return { compat, plan: planRes.plan, hlsMetrics }
    } finally {
      await muxer?.stop()
      await manager.dispose()
    }
  }

  it('verifies H.264+AAC (TS+TS) with positive +5.37s offset on both HLS and assembled live.ts', async () => {
    await runSyncCase({
      name: 'h264_ts_plus_5_37s',
      videoCodec: 'h264',
      videoFmp4: false,
      audioDelaySeconds: 5.37,
      officialAnchorTime: 3.65,
      negativeOffsetStrategy: 'advance-audio-segment',
      verifyLiveTs: true,
    })
  }, 90_000)

  it('benchmarks negative sub-segment delta (-3.62s) comparing advance-audio-segment vs direct negative -itsoffset', async () => {
    // Official anchor at 7.15s (offV = 1.15? Wait: 7.15 = 3*2 + 1.15 -> pick 6.25s so offV=0.25s; commentary at 2.63s -> offA=0.63s => delta = -0.38s < 0)
    await runSyncCase({
      name: 'h264_ts_minus_3_62s_advance',
      videoCodec: 'h264',
      videoFmp4: false,
      audioDelaySeconds: -3.62,
      officialAnchorTime: 6.25,
      negativeOffsetStrategy: 'advance-audio-segment',
      verifyLiveTs: true,
    })
    await runSyncCase({
      name: 'h264_ts_minus_3_62s_direct',
      videoCodec: 'h264',
      videoFmp4: false,
      audioDelaySeconds: -3.62,
      officialAnchorTime: 6.25,
      negativeOffsetStrategy: 'direct',
      verifyLiveTs: false,
    })
  }, 150_000)

  it('verifies HEVC+AAC (TS+TS) with +4.42s offset into Safari-compliant hvc1 fMP4 HLS', async () => {
    const res = await runSyncCase({
      name: 'hevc_ts_plus_4_42s',
      videoCodec: 'hevc',
      videoFmp4: false,
      audioDelaySeconds: 4.42,
      officialAnchorTime: 3.70,
      negativeOffsetStrategy: 'advance-audio-segment',
      verifyLiveTs: false,
    })
    expect(res.compat.recommendedOutput).toBe('fmp4')
  }, 90_000)

  it('verifies mixed fMP4 (H.264) + TS (AAC) with +3.28s offset into MPEG-TS HLS and live.ts', async () => {
    await runSyncCase({
      name: 'fmp4_h264_plus_ts_aac_3_28s',
      videoCodec: 'h264',
      videoFmp4: true,
      audioDelaySeconds: 3.28,
      officialAnchorTime: 3.80,
      negativeOffsetStrategy: 'advance-audio-segment',
      verifyLiveTs: true,
    })
  }, 90_000)

  it('probes VP9+AAC via pipe ffprobe, disables TS output, and muxes synchronized fMP4 HLS', async () => {
    const res = await runSyncCase({
      name: 'fmp4_vp9_plus_ts_aac_2_45s',
      videoCodec: 'vp9',
      videoFmp4: true,
      audioDelaySeconds: 2.45,
      officialAnchorTime: 3.60,
      negativeOffsetStrategy: 'advance-audio-segment',
      verifyLiveTs: false,
    })
    expect(res.compat.videoCodec).toBe('vp9')
    expect(res.compat.supportsTsOutput).toBe(false)
    expect(res.compat.supportsFmp4Output).toBe(true)
    expect(res.compat.recommendedOutput).toBe('fmp4')
  }, 90_000)

  it('detects real upstream disconnect/discontinuity, refuses to splice across lost frames, rebuilds with fresh anchor, and restores sync', async () => {
    if (!root) root = await mkdtemp(path.join(os.tmpdir(), 'fy1-stage1-'))
    const caseDir = path.join(root, 'discontinuity_rebuild')
    await mkdir(caseDir, { recursive: true })

    // Official continuous 32s; commentary splits into part1 (0..8s) + 3s lost gap + part2 (11..32s).
    const officialFile = path.join(caseDir, 'official.mp4')
    const comPart1 = path.join(caseDir, 'com_part1.mp4')
    const comPart2 = path.join(caseDir, 'com_part2.mp4')
    generateBeatMedia(officialFile, 0, 'h264', 32, 0)
    generateBeatMedia(comPart1, 0, 'h264', 8, 0)
    // part2 represents the same real event timeline starting at t=11s (3s of upstream stream lost!)
    generateBeatMedia(comPart2, 0, 'h264', 21, 11)

    const userDataDir = path.join(caseDir, 'userdata')
    const manager = new BufferManager({
      userDataDir,
      ffmpegPath: bundledFfmpeg,
      pollIntervalMs: 100,
      readySeconds: 4,
      backoffMs: [200],
      maxReconnects: 2,
    })

    let comAttempt = 0
    let muxer1: CastMuxer | undefined
    let muxer2: CastMuxer | undefined
    try {
      const offUrl = new URL(`file:///${officialFile.replace(/\\/g, '/')}`).href
      const p1Url = new URL(`file:///${comPart1.replace(/\\/g, '/')}`).href
      const p2Url = new URL(`file:///${comPart2.replace(/\\/g, '/')}`).href

      await Promise.all([
        manager.start('official', async () => ({ url: offUrl, realtime: true })),
        manager.start('commentary', async () => {
          const url = comAttempt++ === 0 ? p1Url : p2Url
          return { url, realtime: true }
        }),
      ])

      // Wait until both roles have initial segments (before part1 finishes)
      const waitInit = Date.now() + 20_000
      while (Date.now() < waitInit) {
        const v = manager.snapshot('official')
        const a = manager.snapshot('commentary')
        if ((v?.segments.length ?? 0) >= 3 && (a?.segments.length ?? 0) >= 3) break
        await new Promise(resolve => setTimeout(resolve, 100))
      }

      const vSnap1 = manager.snapshot('official')!
      const aSnap1 = manager.snapshot('commentary')!
      const plan1 = planCastAlignment(
        vSnap1,
        aSnap1,
        anchorAtMediaTime(vSnap1, 2.3),
        anchorAtMediaTime(aSnap1, 2.3),
      )
      expect(plan1.ok).toBe(true)
      if (!plan1.ok) throw new Error(plan1.reason)

      const rebuildReasons: CastRebuildReason[] = []
      muxer1 = new CastMuxer({
        bufferSource: manager,
        castRootDir: path.join(caseDir, 'cast'),
        plan: plan1.plan,
        pollIntervalMs: 100,
        ffmpegPath: bundledFfmpeg,
        ffprobePath: bundledFfprobe,
        onRebuildNeeded: reason => rebuildReasons.push(reason),
      })
      await muxer1.start()

      // Wait until commentary hits EOF on part1, reconnects to part2 (emitting EXT-X-DISCONTINUITY),
      // and muxer1 catches the discontinuity instead of splicing across the 3-second gap!
      const discDeadline = Date.now() + 30_000
      while (Date.now() < discDeadline) {
        if (rebuildReasons.includes('discontinuity')) break
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      expect(rebuildReasons).toContain('discontinuity')
      await muxer1.stop()

      // Wait until post-discontinuity segments accumulate (>= 12s after discontinuity)
      const postDeadline = Date.now() + 30_000
      let discSeq = -1
      while (Date.now() < postDeadline) {
        const v = manager.snapshot('official')
        const a = manager.snapshot('commentary')
        const discSeg = a?.segments.find(seg => seg.discontinuity)
        if (discSeg) discSeq = discSeg.sequence
        const postAudioSec = discSeq >= 0
          ? (a?.segments.filter(seg => seg.sequence >= discSeq).reduce((s, x) => s + x.duration, 0) ?? 0)
          : 0
        const totalVideoSec = v?.segments.reduce((s, x) => s + x.duration, 0) ?? 0
        if (discSeq >= 0 && postAudioSec >= 12 && totalVideoSec >= 24) break
        await new Promise(resolve => setTimeout(resolve, 150))
      }
      expect(discSeq).toBeGreaterThan(0)

      // Acquire fresh post-discontinuity anchor:
      // official mediaTime = 13.4s corresponds to commentary part2 elapsed = 2.4s (since part2 starts at true t=11s)
      const vSnap2 = manager.snapshot('official')!
      const aSnap2 = manager.snapshot('commentary')!
      const vAnchor2 = anchorAtMediaTime(vSnap2, 13.4)
      const aAnchor2 = anchorAtMediaTime(aSnap2, 2.4, discSeq)
      const plan2 = planCastAlignment(vSnap2, aSnap2, vAnchor2, aAnchor2)
      expect(plan2.ok).toBe(true)
      if (!plan2.ok) throw new Error(plan2.reason)

      muxer2 = new CastMuxer({
        bufferSource: manager,
        castRootDir: path.join(caseDir, 'cast'),
        plan: plan2.plan,
        retainSeconds: 60,
        pollIntervalMs: 100,
        ffmpegPath: bundledFfmpeg,
        ffprobePath: bundledFfprobe,
      })
      await muxer2.start()

      const rebuildWait = Date.now() + 20_000
      while (Date.now() < rebuildWait) {
        if ((muxer2.outputSnapshot()?.segments.length ?? 0) >= 5) break
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      await muxer2.finishInputs()

      const outSnap2 = muxer2.outputSnapshot()!
      const vodPath = path.join(outSnap2.directory, 'verify_post_disc.m3u8')
      await writeFile(vodPath, (await readFile(outSnap2.playlistPath, 'utf8')).trimEnd() + '\n#EXT-X-ENDLIST\n')
      const metrics = measureDecodedBeatSync(vodPath)
      reportRows.push({
        case: 'discontinuity_3s_gap_rebuild',
        endpoint: 'HLS (post-rebuild)',
        codec: 'h264+aac',
        strategy: plan2.plan.strategyUsed,
        itsoffsetS: plan2.plan.audioItsoffsetSeconds,
        beats: metrics.matchedBeats,
        meanMs: metrics.meanOffsetMs,
        maxAbsMs: metrics.maxAbsOffsetMs,
        maxGapErrMs: metrics.maxIntervalErrorMs,
      })

      expect(metrics.matchedBeats).toBeGreaterThanOrEqual(4)
      expect(metrics.maxAbsOffsetMs).toBeLessThanOrEqual(350)
      expect(metrics.maxIntervalErrorMs).toBeLessThanOrEqual(100)
    } finally {
      await muxer1?.stop()
      await muxer2?.stop()
      await manager.dispose()
    }
  }, 120_000)
})
