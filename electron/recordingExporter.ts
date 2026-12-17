/**
 * FFmpeg-powered preview frame extraction and MP4 export engine for cache-backed recordings.
 *
 * - Preview frames decode directly from local VOD playlists via short-lived FFmpeg processes
 *   piping bounded RGBA frames (zero temp image files, immediately cancellable while scrubbing).
 * - Export splits cleanly between lossless `-c:v copy` remux (camera off + original dimensions/fps)
 *   and libx264 composited export (cropped camera + antialiased rounded alpha mask & translucent
 *   border via `alphamerge` + `overlay`, with lossless AAC audio copy whenever compatible).
 */

import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import {
  computeCameraOverlayPixels,
  computeOutputDimensions,
  RECORDING_QUALITY_CRF,
  type RecordingCameraLayout,
  type RecordingExportOverrides,
} from '../src/core/recordingLayout'
import type { RoiRect } from '../src/core/profileSchema'
import { cleanProxyEnvironment } from '../server/networkPolicy'
import { killProcessTree } from './bufferManager'
import { generateRoundedBorderPng, generateRoundedMaskPng } from './recordingMaskPng'

export interface TrackMediaProbe {
  width: number
  height: number
  sar: number
  fps: number | null
  videoCodec: string | null
  audioCodec: string | null
  durationSeconds: number | null
}

export interface PreviewFrameResult {
  width: number
  height: number
  rgba: Uint8Array
}

export interface ExportProgressEvent {
  percent: number
  encodedSeconds: number
  totalSeconds: number
  lossless: boolean
}

export interface RecordingExportPlanInput {
  workDir: string
  videoPlaylistPath: string
  videoContainer: 'fmp4' | 'mpegts'
  videoStartOffset: number
  videoProbe: TrackMediaProbe
  audioPlaylistPath: string
  audioContainer: 'fmp4' | 'mpegts'
  audioStartOffset: number
  audioProbe: TrackMediaProbe
  sameInput: boolean
  /** Commentary playlist (carries the streamer camera) when distinct or same as audio input. */
  cameraPlaylistPath?: string
  cameraStartOffset?: number
  cameraProbe?: TrackMediaProbe
  cameraCrop: RoiRect | null
  durationSeconds: number
  overrides: RecordingExportOverrides
  outputPath: string
}

export interface RecordingExportCommand {
  args: string[]
  lossless: boolean
  outputWidth: number
  outputHeight: number
  tempArtifacts: string[]
}

const MP4_COPY_VIDEO_CODECS = new Set(['h264', 'hevc', 'vp9', 'av1'])
const MAX_FFPROBE_STDOUT = 256 * 1024

function parseFraction(raw: unknown): number | null {
  if (typeof raw !== 'string' || !raw.trim()) return null
  const parts = raw.trim().split('/')
  if (parts.length === 1) {
    const val = Number(parts[0])
    return Number.isFinite(val) && val > 0 ? val : null
  }
  if (parts.length === 2) {
    const num = Number(parts[0])
    const den = Number(parts[1])
    if (Number.isFinite(num) && Number.isFinite(den) && num > 0 && den > 0) {
      return num / den
    }
  }
  return null
}

function parseSar(raw: unknown): number {
  if (typeof raw !== 'string' || !raw.includes(':')) return 1
  const parts = raw.split(':')
  const n = Number(parts[0])
  const d = Number(parts[1])
  if (Number.isFinite(n) && Number.isFinite(d) && n > 0 && d > 0) return n / d
  return 1
}

function terminateChild(child: ChildProcess): Promise<void> {
  return killProcessTree(child).catch(() => {
    try { child.kill('SIGKILL') } catch { /* Already exited. */ }
  })
}

export async function probeLocalMedia(
  ffprobePath: string,
  mediaPath: string,
  signal?: AbortSignal,
  timeoutMs = 15_000,
): Promise<TrackMediaProbe> {
  signal?.throwIfAborted()
  const args = [
    '-v', 'error',
    '-protocol_whitelist', 'file',
    '-show_entries', 'stream=codec_type,codec_name,width,height,sample_aspect_ratio,avg_frame_rate,r_frame_rate:format=duration',
    '-of', 'json',
    mediaPath,
  ]

  const stdout = await new Promise<string>((resolve, reject) => {
    const child = spawn(ffprobePath, args, {
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
      env: cleanProxyEnvironment(process.env),
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    let err = ''
    let settled = false
    const done = (fn: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      fn()
    }
    const onAbort = () => {
      void terminateChild(child)
      done(() => reject(new Error('媒体探测已取消')))
    }
    const timer = setTimeout(() => {
      void terminateChild(child)
      done(() => reject(new Error('媒体探测超时')))
    }, timeoutMs)
    signal?.addEventListener('abort', onAbort, { once: true })
    child.stdout.on('data', chunk => {
      out += String(chunk)
      if (out.length > MAX_FFPROBE_STDOUT) {
        void terminateChild(child)
        done(() => reject(new Error('媒体探测输出超出上限')))
      }
    })
    child.stderr.on('data', chunk => {
      err = (err + String(chunk)).slice(-2048)
    })
    child.once('error', error => done(() => reject(error)))
    child.once('close', code => {
      if (code === 0) done(() => resolve(out))
      else done(() => reject(new Error(`ffprobe exited with ${code}: ${err.trim()}`)))
    })
  })

  const parsed = JSON.parse(stdout) as {
    streams?: Array<{
      codec_type?: string
      codec_name?: string
      width?: number
      height?: number
      sample_aspect_ratio?: string
      avg_frame_rate?: string
      r_frame_rate?: string
    }>
    format?: { duration?: string }
  }
  const streams = parsed.streams ?? []
  const video = streams.find(s => s.codec_type === 'video')
  const audio = streams.find(s => s.codec_type === 'audio')
  const fps = parseFraction(video?.avg_frame_rate) ?? parseFraction(video?.r_frame_rate)
  const durationNum = parsed.format?.duration !== undefined ? Number(parsed.format.duration) : Number.NaN
  return {
    width: typeof video?.width === 'number' && video.width > 0 ? video.width : 0,
    height: typeof video?.height === 'number' && video.height > 0 ? video.height : 0,
    sar: parseSar(video?.sample_aspect_ratio),
    fps: fps && fps <= 240 ? Math.round(fps * 100) / 100 : null,
    videoCodec: video?.codec_name?.toLowerCase() ?? null,
    audioCodec: audio?.codec_name?.toLowerCase() ?? null,
    durationSeconds: Number.isFinite(durationNum) && durationNum > 0 ? durationNum : null,
  }
}

export function computePreviewDimensions(
  sourceWidth: number,
  sourceHeight: number,
  maxWidth = 960,
): { width: number; height: number } {
  const safeW = Number.isFinite(sourceWidth) && sourceWidth >= 2 ? sourceWidth : 1280
  const safeH = Number.isFinite(sourceHeight) && sourceHeight >= 2 ? sourceHeight : 720
  const scale = Math.min(1, maxWidth / safeW, Math.round(maxWidth * 9 / 16) / safeH)
  const width = Math.max(2, Math.floor((safeW * scale) / 2) * 2)
  const height = Math.max(2, Math.floor((safeH * scale) / 2) * 2)
  return { width, height }
}

/**
 * Extract a single RGBA video frame at `seekSeconds` from a local VOD HLS playlist using
 * the bundled FFmpeg `rawvideo` muxer over stdout.
 */
export async function extractPreviewFrame(input: {
  ffmpegPath: string
  playlistPath: string
  seekSeconds: number
  sourceWidth: number
  sourceHeight: number
  maxWidth?: number
  signal?: AbortSignal
  timeoutMs?: number
}): Promise<PreviewFrameResult> {
  input.signal?.throwIfAborted()
  const { width, height } = computePreviewDimensions(input.sourceWidth, input.sourceHeight, input.maxWidth ?? 960)
  const expectedBytes = width * height * 4
  const seek = Math.max(0, Number.isFinite(input.seekSeconds) ? input.seekSeconds : 0)
  const args = [
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-protocol_whitelist', 'file',
    '-ss', seek.toFixed(3),
    '-i', input.playlistPath,
    '-frames:v', '1',
    '-vf', `scale=${width}:${height}:flags=bilinear`,
    '-f', 'rawvideo',
    '-pix_fmt', 'rgba',
    'pipe:1',
  ]

  const bytes = await new Promise<Buffer>((resolve, reject) => {
    const child = spawn(input.ffmpegPath, args, {
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
      env: cleanProxyEnvironment(process.env),
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const chunks: Buffer[] = []
    let total = 0
    let stderr = ''
    let settled = false
    const done = (fn: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      input.signal?.removeEventListener('abort', onAbort)
      fn()
    }
    const onAbort = () => {
      void terminateChild(child)
      done(() => reject(new Error('预览抽帧已取消')))
    }
    const timer = setTimeout(() => {
      void terminateChild(child)
      done(() => reject(new Error('预览抽帧超时')))
    }, input.timeoutMs ?? 12_000)
    input.signal?.addEventListener('abort', onAbort, { once: true })
    child.stdout.on('data', (chunk: Buffer) => {
      total += chunk.length
      if (total <= expectedBytes) {
        chunks.push(chunk)
      } else {
        const overflow = total - expectedBytes
        if (chunk.length > overflow) {
          chunks.push(chunk.subarray(0, chunk.length - overflow))
        }
      }
    })
    child.stderr.on('data', chunk => {
      stderr = (stderr + String(chunk)).slice(-2048)
    })
    child.once('error', error => done(() => reject(error)))
    child.once('close', code => {
      const merged = Buffer.concat(chunks)
      if (code === 0 && merged.length >= expectedBytes) {
        done(() => resolve(merged.subarray(0, expectedBytes)))
      } else {
        done(() => reject(new Error(`预览抽帧失败 (${code}): ${stderr.trim() || `got ${merged.length}/${expectedBytes} bytes`}`)))
      }
    })
  })

  return { width, height, rgba: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) }
}

export function shouldUseLosslessVideoCopy(input: {
  cameraEnabled: boolean
  hasCameraCrop: boolean
  overrides: RecordingExportOverrides
  videoCodec: string | null
}): boolean {
  if (input.cameraEnabled && input.hasCameraCrop) return false
  if (input.overrides.resolution !== 'source') return false
  if (input.overrides.fps !== 'source') return false
  return Boolean(input.videoCodec && MP4_COPY_VIDEO_CODECS.has(input.videoCodec.toLowerCase()))
}

/**
 * Construct FFmpeg CLI arguments and any temporary static alpha/border PNG assets for exporting
 * a recorded clip to MP4.
 */
export async function buildRecordingExportCommand(input: RecordingExportPlanInput): Promise<RecordingExportCommand> {
  const duration = Math.max(0.2, input.durationSeconds)
  const cameraActive = Boolean(
    input.overrides.camera.enabled
    && input.cameraCrop
    && input.cameraPlaylistPath
    && input.cameraProbe
    && input.cameraProbe.width > 0
    && input.cameraProbe.height > 0,
  )
  const lossless = shouldUseLosslessVideoCopy({
    cameraEnabled: cameraActive,
    hasCameraCrop: Boolean(input.cameraCrop),
    overrides: input.overrides,
    videoCodec: input.videoProbe.videoCodec,
  })

  const outDims = computeOutputDimensions(
    input.videoProbe.width,
    input.videoProbe.height,
    lossless ? 'source' : input.overrides.resolution,
  )
  const tempArtifacts: string[] = []
  const args: string[] = [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    '-protocol_whitelist', 'file',
    '-ss', Math.max(0, input.videoStartOffset).toFixed(3),
    '-t', duration.toFixed(3),
    '-i', input.videoPlaylistPath,
  ]

  let audioInputIdx = 0
  let cameraInputIdx = 0
  const needsSecondInput = !input.sameInput || (cameraActive && input.cameraPlaylistPath !== input.videoPlaylistPath)
  if (needsSecondInput) {
    const secondPath = input.sameInput ? input.cameraPlaylistPath! : input.audioPlaylistPath
    const secondOffset = input.sameInput ? (input.cameraStartOffset ?? 0) : input.audioStartOffset
    args.push(
      '-protocol_whitelist', 'file',
      '-ss', Math.max(0, secondOffset).toFixed(3),
      '-t', duration.toFixed(3),
      '-i', secondPath,
    )
    if (!input.sameInput) audioInputIdx = 1
    if (cameraActive && input.cameraPlaylistPath === secondPath) cameraInputIdx = 1
  }

  const audioCodec = input.audioProbe.audioCodec?.toLowerCase() ?? null
  const hasAudio = audioCodec !== null
  const copyAudio = hasAudio && audioCodec === 'aac'

  if (lossless) {
    args.push('-map', '0:v:0')
    if (hasAudio) args.push('-map', `${audioInputIdx}:a:0?`)
    args.push('-c:v', 'copy')
    if (input.videoProbe.videoCodec?.toLowerCase() === 'hevc') {
      args.push('-tag:v', 'hvc1')
    }
    if (hasAudio) {
      if (copyAudio) {
        args.push('-c:a', 'copy')
        if (input.audioContainer === 'mpegts') {
          args.push('-bsf:a', 'aac_adtstoasc')
        }
      } else {
        args.push('-c:a', 'aac', '-b:a', '192k')
      }
    }
    args.push('-sn', '-dn', '-movflags', '+faststart', '-progress', 'pipe:1', input.outputPath)
    return {
      args,
      lossless: true,
      outputWidth: outDims.width,
      outputHeight: outDims.height,
      tempArtifacts,
    }
  }

  // Composited / transcoded H.264 branch
  const overlay = cameraActive && input.cameraCrop && input.cameraProbe
    ? computeCameraOverlayPixels({
        outputWidth: outDims.width,
        outputHeight: outDims.height,
        commentaryWidth: input.cameraProbe.width,
        commentaryHeight: input.cameraProbe.height,
        commentarySar: input.cameraProbe.sar,
        crop: input.cameraCrop,
        layout: input.overrides.camera,
      })
    : null

  let nextInputIdx = needsSecondInput ? 2 : 1
  let maskInputIdx: number | null = null
  let borderInputIdx: number | null = null

  if (overlay && overlay.radiusPx > 0) {
    const maskPath = path.join(input.workDir, `export-mask-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.png`)
    await fs.writeFile(maskPath, generateRoundedMaskPng(overlay.destW, overlay.destH, overlay.radiusPx), { mode: 0o600 })
    tempArtifacts.push(maskPath)
    args.push('-protocol_whitelist', 'file', '-i', maskPath)
    maskInputIdx = nextInputIdx++
  }

  if (overlay && overlay.borderPx > 0) {
    const borderPath = path.join(input.workDir, `export-border-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.png`)
    await fs.writeFile(borderPath, generateRoundedBorderPng(overlay.destW, overlay.destH, overlay.radiusPx, overlay.borderPx), { mode: 0o600 })
    tempArtifacts.push(borderPath)
    args.push('-protocol_whitelist', 'file', '-i', borderPath)
    borderInputIdx = nextInputIdx++
  }

  const fpsTarget = input.overrides.fps === '60' ? 60 : input.overrides.fps === '30' ? 30 : null
  const fpsClause = fpsTarget ? `,fps=${fpsTarget}` : ''
  const filterParts: string[] = []
  filterParts.push(
    `[0:v:0]scale=${outDims.width}:${outDims.height}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${outDims.width}:${outDims.height}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1${fpsClause}[base]`,
  )

  let finalVideoPad = '[vout]'
  if (overlay) {
    const { crop, destX, destY, destW, destH } = overlay
    filterParts.push(
      `[${cameraInputIdx}:v:0]crop=${crop.width}:${crop.height}:${crop.x}:${crop.y},scale=${destW}:${destH}:flags=lanczos,setsar=1${fpsClause},format=rgba[cam_raw]`,
    )
    let camPad = '[cam_raw]'
    if (maskInputIdx !== null) {
      filterParts.push(
        `[${maskInputIdx}:v]format=gray[cam_mask]`,
        `[cam_raw][cam_mask]alphamerge=eof_action=repeat:repeatlast=1:shortest=0[cam_shaped]`,
      )
      camPad = '[cam_shaped]'
    }
    if (borderInputIdx !== null) {
      filterParts.push(
        `${camPad}[${borderInputIdx}:v]overlay=x=0:y=0:format=rgb:eof_action=repeat:repeatlast=1:shortest=0[cam_bordered]`,
      )
      camPad = '[cam_bordered]'
    }
    filterParts.push(
      `[base]${camPad}overlay=x=${destX}:y=${destY}:eof_action=pass:repeatlast=0:shortest=0,format=yuv420p[vout]`,
    )
  } else {
    filterParts.push('[base]format=yuv420p[vout]')
  }

  const qualityCfg = RECORDING_QUALITY_CRF[input.overrides.quality]
  args.push(
    '-filter_complex', filterParts.join(';'),
    '-map', finalVideoPad,
    ...(hasAudio ? ['-map', `${audioInputIdx}:a:0?`] : []),
    '-c:v', 'libx264',
    '-preset', qualityCfg.preset,
    '-crf', String(qualityCfg.crf),
    '-pix_fmt', 'yuv420p',
    ...(fpsTarget ? ['-fps_mode', 'cfr'] : []),
  )
  if (hasAudio) {
    if (copyAudio) {
      args.push('-c:a', 'copy')
      if (input.audioContainer === 'mpegts') {
        args.push('-bsf:a', 'aac_adtstoasc')
      }
    } else {
      args.push('-c:a', 'aac', '-b:a', '192k')
    }
  }
  args.push('-sn', '-dn', '-movflags', '+faststart', '-progress', 'pipe:1', input.outputPath)

  return {
    args,
    lossless: false,
    outputWidth: outDims.width,
    outputHeight: outDims.height,
    tempArtifacts,
  }
}

export async function runRecordingExport(input: {
  ffmpegPath: string
  ffprobePath: string
  plan: RecordingExportPlanInput
  signal: AbortSignal
  onProgress?: (event: ExportProgressEvent) => void
}): Promise<{ width: number; height: number; lossless: boolean; durationSeconds: number }> {
  input.signal.throwIfAborted()
  const command = await buildRecordingExportCommand(input.plan)
  const totalSeconds = Math.max(0.2, input.plan.durationSeconds)
  try {
    await new Promise<void>((resolve, reject) => {
      if (input.signal.aborted) {
        reject(new Error('导出已取消'))
        return
      }
      const child = spawn(input.ffmpegPath, command.args, {
        shell: false,
        windowsHide: true,
        detached: process.platform !== 'win32',
        env: cleanProxyEnvironment(process.env),
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let stdoutBuf = ''
      let stderrTail = ''
      let settled = false
      const done = (fn: () => void) => {
        if (settled) return
        settled = true
        input.signal.removeEventListener('abort', onAbort)
        fn()
      }
      const onAbort = () => {
        void terminateChild(child).finally(() => done(() => reject(new Error('导出已取消'))))
      }
      input.signal.addEventListener('abort', onAbort, { once: true })

      child.stdout.on('data', chunk => {
        stdoutBuf += String(chunk)
        const lines = stdoutBuf.split(/\r?\n/)
        stdoutBuf = lines.pop() ?? ''
        for (const line of lines) {
          if (line.startsWith('out_time_us=')) {
            const us = Number(line.slice(12))
            if (Number.isFinite(us) && us >= 0) {
              const encodedSeconds = Math.min(totalSeconds, us / 1_000_000)
              const percent = Math.min(99, Math.max(0, Math.round((encodedSeconds / totalSeconds) * 100)))
              input.onProgress?.({
                percent,
                encodedSeconds,
                totalSeconds,
                lossless: command.lossless,
              })
            }
          } else if (line === 'progress=end') {
            input.onProgress?.({
              percent: 100,
              encodedSeconds: totalSeconds,
              totalSeconds,
              lossless: command.lossless,
            })
          }
        }
      })
      child.stderr.on('data', chunk => {
        stderrTail = (stderrTail + String(chunk)).slice(-4096)
      })
      child.once('error', error => done(() => reject(error)))
      child.once('close', code => {
        if (input.signal.aborted) {
          done(() => reject(new Error('导出已取消')))
          return
        }
        if (code === 0) {
          done(() => resolve())
        } else {
          done(() => reject(new Error(`导出视频失败 (${code}): ${stderrTail.trim()}`)))
        }
      })
    })

    input.signal.throwIfAborted()
    const probed = await probeLocalMedia(input.ffprobePath, input.plan.outputPath, input.signal)
    if (!probed.videoCodec || probed.width < 2 || probed.height < 2) {
      throw new Error('导出的视频文件校验失败，缺少有效画面轨')
    }
    return {
      width: probed.width,
      height: probed.height,
      lossless: command.lossless,
      durationSeconds: probed.durationSeconds ?? totalSeconds,
    }
  } finally {
    await Promise.all(command.tempArtifacts.map(file => fs.rm(file, { force: true }).catch(() => {})))
  }
}

export function defaultLayoutFromCameraWindow(
  windowConfig: { x: number; y: number; width: number; radius: number; border: number } | null | undefined,
  enabled: boolean,
): RecordingCameraLayout {
  if (!windowConfig) {
    return { enabled, x: 0.02, y: 0.95, width: 0.22, radius: 10, border: 2 }
  }
  return {
    enabled,
    x: windowConfig.x,
    y: windowConfig.y,
    width: windowConfig.width,
    radius: windowConfig.radius,
    border: windowConfig.border,
  }
}
