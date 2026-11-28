import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import type { BufferRoleSnapshot, BufferSegmentSnapshot } from '../bufferManager'
import { cleanProxyEnvironment } from '../../server/networkPolicy'
import { locateTool } from '../toolLocator'

export type CastInputContainer = 'mpegts' | 'fmp4'

export interface CastTrackProbe {
  container: CastInputContainer
  videoCodec: string | null
  audioCodec: string | null
  width?: number
  height?: number
}

export interface CastCompatibility {
  videoCodec: string | null
  audioCodec: string | null
  videoContainer: CastInputContainer
  audioContainer: CastInputContainer
  supportsTsOutput: boolean
  supportsFmp4Output: boolean
  recommendedOutput: CastInputContainer | null
  unsupportedReason?: 'missing-video' | 'missing-audio' | 'unsupported-video-codec' | 'unsupported-audio-codec'
}

const TS_COMPATIBLE_VIDEO_CODECS = new Set(['h264', 'hevc'])
const FMP4_COMPATIBLE_VIDEO_CODECS = new Set(['h264', 'hevc', 'vp9', 'av1'])
const SUPPORTED_AUDIO_CODECS = new Set(['aac'])
const MAX_PROBE_STDOUT_BYTES = 256 * 1024

export function segmentContainer(segment: Pick<BufferSegmentSnapshot, 'uri' | 'init'>): CastInputContainer {
  return segment.init || segment.uri.endsWith('.m4s') ? 'fmp4' : 'mpegts'
}

/**
 * Classify actual probed video/audio codecs into zero-transcode output capabilities
 * for the bundled LGPL FFmpeg build (`-c copy`, no audio/video encoders).
 */
export function classifyCastCodecs(
  video: Pick<CastTrackProbe, 'videoCodec' | 'container'>,
  audio: Pick<CastTrackProbe, 'audioCodec' | 'container'>,
): CastCompatibility {
  const videoCodec = video.videoCodec?.toLowerCase() ?? null
  const audioCodec = audio.audioCodec?.toLowerCase() ?? null

  if (!videoCodec) {
    return {
      videoCodec,
      audioCodec,
      videoContainer: video.container,
      audioContainer: audio.container,
      supportsTsOutput: false,
      supportsFmp4Output: false,
      recommendedOutput: null,
      unsupportedReason: 'missing-video',
    }
  }
  if (!audioCodec) {
    return {
      videoCodec,
      audioCodec,
      videoContainer: video.container,
      audioContainer: audio.container,
      supportsTsOutput: false,
      supportsFmp4Output: false,
      recommendedOutput: null,
      unsupportedReason: 'missing-audio',
    }
  }
  if (!SUPPORTED_AUDIO_CODECS.has(audioCodec)) {
    return {
      videoCodec,
      audioCodec,
      videoContainer: video.container,
      audioContainer: audio.container,
      supportsTsOutput: false,
      supportsFmp4Output: false,
      recommendedOutput: null,
      unsupportedReason: 'unsupported-audio-codec',
    }
  }
  if (!FMP4_COMPATIBLE_VIDEO_CODECS.has(videoCodec)) {
    return {
      videoCodec,
      audioCodec,
      videoContainer: video.container,
      audioContainer: audio.container,
      supportsTsOutput: false,
      supportsFmp4Output: false,
      recommendedOutput: null,
      unsupportedReason: 'unsupported-video-codec',
    }
  }

  const supportsTsOutput = TS_COMPATIBLE_VIDEO_CODECS.has(videoCodec)
  const supportsFmp4Output = true
  // Apple HLS Authoring Specification requires HEVC to be packaged in fMP4 (never MPEG-TS)
  // for Safari / AirPlay playback. MPEG-TS remains available when explicitly requested for DLNA.
  const recommendedOutput: CastInputContainer = videoCodec === 'h264' ? 'mpegts' : 'fmp4'
  return {
    videoCodec,
    audioCodec,
    videoContainer: video.container,
    audioContainer: audio.container,
    supportsTsOutput,
    supportsFmp4Output,
    recommendedOutput,
  }
}

export interface ProbeOptions {
  ffprobePath?: string | (() => Promise<string>)
  timeoutMs?: number
  signal?: AbortSignal
}

/**
 * Probe actual media codecs from a buffered segment by reading its bytes in Node
 * (closing the file handle immediately) and piping them into `ffprobe -i pipe:0`.
 * No external process ever opens a file handle inside `BufferManager`'s directory.
 */
export async function probeBufferedSegment(
  snapshot: BufferRoleSnapshot,
  segment: BufferSegmentSnapshot,
  options: ProbeOptions = {},
): Promise<CastTrackProbe> {
  const container = segmentContainer(segment)
  const chunks: Buffer[] = []
  const { signal } = options
  if (segment.init) {
    chunks.push(await readFile(path.join(snapshot.directory, segment.init), { signal }))
  }
  chunks.push(await readFile(path.join(snapshot.directory, segment.uri), { signal }))
  const payload = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks)
  return await probeMediaBytes(payload, container, options)
}

export async function probeMediaBytes(
  payload: Buffer,
  container: CastInputContainer,
  options: ProbeOptions = {},
): Promise<CastTrackProbe> {
  options.signal?.throwIfAborted()
  const ffprobe = typeof options.ffprobePath === 'function'
    ? await options.ffprobePath()
    : options.ffprobePath ?? await locateTool('ffprobe')
  options.signal?.throwIfAborted()
  const timeoutMs = options.timeoutMs ?? 8_000

  const args = [
    '-v', 'error',
    '-protocol_whitelist', 'pipe',
    '-f', container === 'fmp4' ? 'mov' : 'mpegts',
    '-show_entries', 'stream=codec_type,codec_name,width,height',
    '-of', 'json',
    '-i', 'pipe:0',
  ]

  const jsonText = await new Promise<string>((resolve, reject) => {
    const child = spawn(ffprobe, args, {
      shell: false,
      windowsHide: true,
      signal: options.signal,
      env: cleanProxyEnvironment(process.env),
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn()
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      finish(() => reject(new Error('ffprobe timed out')))
    }, timeoutMs)

    child.stdout.on('data', chunk => {
      stdout += String(chunk)
      if (stdout.length > MAX_PROBE_STDOUT_BYTES) {
        child.kill('SIGKILL')
        finish(() => reject(new Error('ffprobe output exceeded limit')))
      }
    })
    child.stderr.on('data', chunk => {
      stderr = (stderr + String(chunk)).slice(-4096)
    })
    child.once('error', error => finish(() => reject(error)))
    child.once('close', code => {
      if (code === 0) finish(() => resolve(stdout))
      else finish(() => reject(new Error(`ffprobe exited with code ${code}: ${stderr.trim()}`)))
    })
    // ffprobe may exit early once streams are parsed; ignore broken pipe errors.
    child.stdin.on('error', () => {})
    child.stdin.end(payload)
  })

  const parsed = JSON.parse(jsonText) as {
    streams?: Array<{ codec_type?: string; codec_name?: string; width?: number; height?: number }>
  }
  const streams = parsed.streams ?? []
  const video = streams.find(stream => stream.codec_type === 'video')
  const audio = streams.find(stream => stream.codec_type === 'audio')
  return {
    container,
    videoCodec: video?.codec_name?.toLowerCase() ?? null,
    audioCodec: audio?.codec_name?.toLowerCase() ?? null,
    ...(typeof video?.width === 'number' && video.width > 0 ? { width: video.width } : {}),
    ...(typeof video?.height === 'number' && video.height > 0 ? { height: video.height } : {}),
  }
}
