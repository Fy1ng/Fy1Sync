import { spawn, type SpawnOptions } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { Writable } from 'node:stream'
import { adaptiveTransport, type AdaptiveTransport } from '../adaptiveTransport'
import {
  killProcessTree,
  parseHlsSegments,
  type BufferChild,
  type BufferRoleSnapshot,
  type HlsSegment,
  type Role,
} from '../bufferManager'
import { locateTool } from '../toolLocator'
import { cleanProxyEnvironment } from '../../server/networkPolicy'
import type { CastAlignmentPlan } from './castAnchor'
import {
  classifyCastCodecs,
  probeBufferedSegment,
  segmentContainer,
  type CastCompatibility,
  type CastInputContainer,
} from './castProbe'
import { Fmp4Broadcaster } from './fmp4Broadcaster'

export interface CastBufferSource {
  snapshot(role: Role): BufferRoleSnapshot | null
  subscribeSnapshots(listener: (role: Role, snapshot: BufferRoleSnapshot | null) => void): () => void
}

export type CastRebuildReason =
  | 'generation-changed'
  | 'discontinuity'
  | 'segment-evicted'
  | 'muxer-exited'
  | 'pipe-error'

export interface CastPublishedSegment extends HlsSegment {
  sequence: number
  filePath: string
}

export interface CastOutputSnapshot {
  muxId: string
  directory: string
  outputContainer: CastInputContainer
  compatibility: CastCompatibility
  playlistPath: string
  segments: readonly CastPublishedSegment[]
  nextSequence: number
  removedDiscontinuities: number
  /** Cumulative emitted media duration (seconds) since this muxer started at plan.videoStartSequence. */
  totalEmittedDurationSeconds: number
  /** Program-Date-Time (Unix ms) at the end of the newest published segment, if available. */
  lastSegmentEndPdtMs: number | null
}

export interface CastMuxerOptions {
  bufferSource: CastBufferSource
  castRootDir: string
  videoRole?: Role
  audioRole?: Role
  plan: CastAlignmentPlan
  /** Optional strict container override; throws if unsupported by probed codecs. */
  outputContainer?: CastInputContainer
  /** Optional soft container preference (e.g. DLNA MPEG-TS mode); falls back to recommendedOutput if unsupported. */
  preferredOutputContainer?: CastInputContainer
  /** Monotonic run ID across rebuilds so segment filenames never collide in player caches. */
  runId?: number
  /** Starting EXT-X-MEDIA-SEQUENCE for monotonic playlist continuity across rebuilds. */
  initialMediaSequence?: number
  /** Starting EXT-X-DISCONTINUITY-SEQUENCE across rebuilds. */
  initialDiscontinuitySequence?: number
  /** Mark the first published segment with EXT-X-DISCONTINUITY (true on rebuilds). */
  startWithDiscontinuity?: boolean
  /** Retain directory on stop (caller deletes after grace period so in-flight HTTP fetches finish). */
  keepDirectoryOnStop?: boolean
  /** Enable simultaneous low-latency 0.5s fragmented MP4 stream on stdout (`pipe:1`). Default true. */
  enableFmp4Stream?: boolean
  retainSeconds?: number
  deleteGraceMs?: number
  pollIntervalMs?: number
  ffmpegPath?: string | (() => Promise<string>)
  ffprobePath?: string | (() => Promise<string>)
  probe?: typeof probeBufferedSegment
  spawn?: (file: string, args: string[], options: SpawnOptions) => BufferChild
  killTree?: (child: BufferChild) => Promise<void>
  transport?: typeof adaptiveTransport
  onOutput?: (snapshot: CastOutputSnapshot) => void
  onRebuildNeeded?: (reason: CastRebuildReason, detail?: string) => void
}

export interface CastFfmpegArgsSpec {
  videoContainer: CastInputContainer
  audioContainer: CastInputContainer
  videoCodec: string
  /** Omit when videoRole === audioRole (single-input passthrough on pipe:0). */
  audioInput?: string
  audioItsoffsetSeconds: number
  outputContainer: CastInputContainer
  outputDir: string
  runId: number
  enableFmp4Stream?: boolean
}

const RAW_MANIFEST_SEGMENTS = 1024
const MAX_MANIFEST_BYTES = 4 * 1024 * 1024
const PUBLISH_RETRY_MS = [10, 25, 50, 100] as const

export function buildCastFfmpegArgs(spec: CastFfmpegArgsSpec): string[] {
  const dual = spec.audioInput !== undefined
  if (dual && spec.audioInput !== 'pipe:3' && !/^\\\\\.\\pipe\\stream-syncer-[a-f0-9-]+$/.test(spec.audioInput!)) {
    throw new Error('invalid cast audio pipe')
  }
  const dir = process.platform === 'win32' ? spec.outputDir.replace(/\\/g, '/') : spec.outputDir
  const args = [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    '-protocol_whitelist', 'pipe',
    '-analyzeduration', '2000000', '-probesize', '4194304',
    '-f', spec.videoContainer === 'fmp4' ? 'mov' : 'mpegts',
    '-i', 'pipe:0',
  ]
  if (dual) {
    if (Number.isFinite(spec.audioItsoffsetSeconds) && Math.abs(spec.audioItsoffsetSeconds) >= 1e-6) {
      args.push('-itsoffset', spec.audioItsoffsetSeconds.toFixed(6))
    }
    args.push(
      '-protocol_whitelist', spec.audioInput === 'pipe:3' ? 'pipe' : 'file',
      '-analyzeduration', '2000000', '-probesize', '4194304',
      '-f', spec.audioContainer === 'fmp4' ? 'mov' : 'mpegts',
      '-i', spec.audioInput!,
      '-map', '0:v:0', '-map', '1:a:0',
    )
  } else {
    args.push('-map', '0:v:0', '-map', '0:a:0?')
  }
  args.push(
    '-c', 'copy', '-sn', '-dn',
    '-thread_queue_size', '512',
  )
  if (spec.outputContainer === 'mpegts' && spec.videoContainer === 'fmp4') {
    if (spec.videoCodec === 'h264') args.push('-bsf:v', 'h264_mp4toannexb')
    else if (spec.videoCodec === 'hevc') args.push('-bsf:v', 'hevc_mp4toannexb')
  }
  if (spec.outputContainer === 'fmp4' && spec.audioContainer === 'mpegts') {
    args.push('-bsf:a', 'aac_adtstoasc')
  }
  const fmp4Out = spec.outputContainer === 'fmp4'
  args.push(
    ...(fmp4Out && spec.videoCodec === 'hevc' ? ['-tag:v', 'hvc1'] : []),
    '-f', 'hls',
    '-hls_time', '2',
    '-hls_list_size', String(RAW_MANIFEST_SEGMENTS),
    '-hls_flags', 'temp_file+program_date_time+omit_endlist+independent_segments',
    ...(fmp4Out
      ? ['-hls_segment_type', 'fmp4', '-hls_fmp4_init_filename', `init_${spec.runId}.mp4`]
      : ['-hls_segment_options', 'mpegts_flags=+resend_headers']),
    '-hls_segment_filename', path.posix.join(dir, `segment_${spec.runId}_%09d.${fmp4Out ? 'm4s' : 'ts'}`),
    path.posix.join(dir, `raw_${spec.runId}.m3u8`),
  )
  if (spec.enableFmp4Stream) {
    args.push(
      ...(dual ? ['-map', '0:v:0', '-map', '1:a:0'] : ['-map', '0:v:0', '-map', '0:a:0?']),
      '-c', 'copy', '-sn', '-dn',
      '-thread_queue_size', '512',
      ...(spec.videoCodec === 'hevc' ? ['-tag:v', 'hvc1'] : []),
      ...(spec.audioContainer === 'mpegts' ? ['-bsf:a', 'aac_adtstoasc'] : []),
      '-f', 'mp4',
      '-movflags', 'frag_keyframe+delay_moov+default_base_moof+skip_trailer',
      '-frag_duration', '500000',
      'pipe:1',
    )
  }
  return args
}

function writeWithBackpressure(stream: Writable, chunk: Buffer, signal: AbortSignal): Promise<void> {
  if (signal.aborted || stream.destroyed || stream.writableEnded) {
    return Promise.reject(new Error('pipe closed'))
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false
    const done = (fn: () => void) => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      stream.removeListener('drain', onDrain)
      stream.removeListener('error', onError)
      stream.removeListener('close', onClose)
      fn()
    }
    const onAbort = () => done(() => reject(new Error('aborted')))
    const onDrain = () => done(resolve)
    const onError = (error: Error) => done(() => reject(error))
    const onClose = () => done(() => reject(new Error('pipe closed')))
    signal.addEventListener('abort', onAbort, { once: true })
    stream.once('error', onError)
    stream.once('close', onClose)
    const ok = stream.write(chunk)
    if (ok) done(resolve)
    else stream.once('drain', onDrain)
  })
}

/**
 * Headless pipe-fed cast muxer:
 * - Reads source segments via short-lived `readFile` (never leaves open OS handles in
 *   `BufferManager`'s directories and never lets FFmpeg/ffprobe open buffer files).
 * - Feeds video (`pipe:0`) and audio (`\\.\pipe\...` on Windows / `pipe:3` on POSIX).
 * - Stops immediately and requests rebuild on any discontinuity, generation change,
 *   or segment eviction (never splices across lost frames).
 * - Publishes a rolling HLS window whose complete sealed `.ts` segments also feed
 *   the `/live.ts` compatibility endpoint cleanly on keyframe boundaries.
 */
export class CastMuxer {
  readonly muxId = randomUUID()
  readonly directory: string
  readonly fmp4: Fmp4Broadcaster
  private readonly videoRole: Role
  private readonly audioRole: Role
  private readonly runId: number
  private readonly startWithDiscontinuity: boolean
  private readonly enableFmp4Stream: boolean
  private readonly retainSeconds: number
  private readonly deleteGraceMs: number
  private readonly pollIntervalMs: number
  private readonly abort = new AbortController()
  private readonly segmentWaiters = new Set<() => void>()
  private readonly outputWaiters = new Set<() => void>()
  private unsubscribeSnapshots?: () => void
  private transportHandle?: AdaptiveTransport
  private directoryCreation?: Promise<string | undefined>
  private child?: BufferChild
  private childExited = false
  private pollTimer?: ReturnType<typeof setTimeout>
  private refreshPromise?: Promise<void>
  private feedTasks: Promise<void>[] = []
  private stopped = false
  private stopPromise?: Promise<void>
  private rebuildEmitted = false
  private compatibilityValue?: CastCompatibility
  private outputContainerValue: CastInputContainer = 'mpegts'
  private lastRawSequence = -1
  private nextSequence: number
  private removedDiscontinuities: number
  private totalEmittedDurationSeconds = 0
  private lastSegmentEndPdtMs: number | null = null
  private segments: CastPublishedSegment[] = []
  private discarded: { uri: string; deleteAfter: number }[] = []

  constructor(private readonly options: CastMuxerOptions) {
    this.directory = path.resolve(options.castRootDir, this.muxId)
    this.fmp4 = new Fmp4Broadcaster({
      onDesync: detail => {
        if (!this.stopped) this.requestRebuild('pipe-error', `fmp4 desync: ${detail}`)
      },
    })
    this.videoRole = options.videoRole ?? 'official'
    this.audioRole = options.audioRole ?? 'commentary'
    this.runId = options.runId ?? 0
    this.startWithDiscontinuity = options.startWithDiscontinuity ?? false
    this.enableFmp4Stream = options.enableFmp4Stream ?? true
    this.nextSequence = options.initialMediaSequence ?? 0
    this.removedDiscontinuities = options.initialDiscontinuitySequence ?? 0
    this.retainSeconds = options.retainSeconds ?? 12
    this.deleteGraceMs = options.deleteGraceMs ?? 8_000
    this.pollIntervalMs = options.pollIntervalMs ?? 80
  }

  get compatibility(): CastCompatibility | undefined {
    return this.compatibilityValue
  }

  outputSnapshot(): CastOutputSnapshot | null {
    if (!this.compatibilityValue) return null
    return {
      muxId: this.muxId,
      directory: this.directory,
      outputContainer: this.outputContainerValue,
      compatibility: this.compatibilityValue,
      playlistPath: path.join(this.directory, 'index.m3u8'),
      segments: this.segments.map(segment => ({ ...segment })),
      nextSequence: this.nextSequence,
      removedDiscontinuities: this.removedDiscontinuities,
      totalEmittedDurationSeconds: this.totalEmittedDurationSeconds,
      lastSegmentEndPdtMs: this.lastSegmentEndPdtMs,
    }
  }

  async start(): Promise<CastCompatibility> {
    if (this.stopped) throw new Error('cast muxer stopped')
    const videoSnap = this.options.bufferSource.snapshot(this.videoRole)
    const audioSnap = this.options.bufferSource.snapshot(this.audioRole)
    if (!videoSnap || !audioSnap) throw new Error('missing source buffer snapshot')
    if (videoSnap.generation !== this.options.plan.videoGeneration || audioSnap.generation !== this.options.plan.audioGeneration) {
      throw new Error('source buffer generation mismatch')
    }
    const videoStartSeg = videoSnap.segments.find(segment => segment.sequence === this.options.plan.videoStartSequence)
    const audioStartSeg = audioSnap.segments.find(segment => segment.sequence === this.options.plan.audioStartSequence)
    if (!videoStartSeg || !audioStartSeg) throw new Error('anchor starting segment not found in buffer')

    const dual = this.videoRole !== this.audioRole
    const probeFn = this.options.probe ?? probeBufferedSegment
    const signal = this.abort.signal
    const probeOptions = { ffprobePath: this.options.ffprobePath, signal }
    const [videoProbe, audioProbe] = dual
      ? await Promise.all([
        probeFn(videoSnap, videoStartSeg, probeOptions),
        probeFn(audioSnap, audioStartSeg, probeOptions),
      ])
      : await (async () => {
        const single = await probeFn(videoSnap, videoStartSeg, probeOptions)
        return [single, single] as const
      })()
    signal.throwIfAborted()
    const compatibility = classifyCastCodecs(videoProbe, audioProbe)
    this.compatibilityValue = compatibility
    if (!compatibility.recommendedOutput || compatibility.unsupportedReason) {
      throw new Error(`unsupported cast media codecs: ${compatibility.unsupportedReason ?? 'unknown'}`)
    }
    let desiredOutput: CastInputContainer
    if (this.options.outputContainer) {
      desiredOutput = this.options.outputContainer
      if (desiredOutput === 'mpegts' && !compatibility.supportsTsOutput) {
        throw new Error(`video codec ${compatibility.videoCodec ?? 'unknown'} cannot be muxed into MPEG-TS`)
      }
    } else if (this.options.preferredOutputContainer === 'mpegts' && compatibility.supportsTsOutput) {
      desiredOutput = 'mpegts'
    } else if (this.options.preferredOutputContainer === 'fmp4' && compatibility.supportsFmp4Output) {
      desiredOutput = 'fmp4'
    } else {
      desiredOutput = compatibility.recommendedOutput
    }
    this.outputContainerValue = desiredOutput

    this.directoryCreation = mkdir(this.directory, { recursive: true, mode: 0o700 })
    await this.directoryCreation
    signal.throwIfAborted()
    const tool = typeof this.options.ffmpegPath === 'function'
      ? await this.options.ffmpegPath()
      : this.options.ffmpegPath ?? await locateTool('ffmpeg')
    signal.throwIfAborted()
    if (dual) {
      const transport = await (this.options.transport ?? adaptiveTransport)(signal)
      if (signal.aborted) transport.close()
      signal.throwIfAborted()
      this.transportHandle = transport
    }

    const args = buildCastFfmpegArgs({
      videoContainer: segmentContainer(videoStartSeg),
      audioContainer: segmentContainer(audioStartSeg),
      videoCodec: compatibility.videoCodec!,
      ...(dual ? { audioInput: this.transportHandle!.audioInput } : {}),
      audioItsoffsetSeconds: dual ? this.options.plan.audioItsoffsetSeconds : 0,
      outputContainer: this.outputContainerValue,
      outputDir: this.directory,
      runId: this.runId,
      enableFmp4Stream: this.enableFmp4Stream,
    })

    const child: BufferChild = (this.options.spawn ?? spawn)(tool, args, {
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
      env: cleanProxyEnvironment(process.env),
      stdio: ['pipe', this.enableFmp4Stream ? 'pipe' : 'ignore', 'pipe', ...(dual && this.transportHandle?.extraPipe ? ['pipe' as const] : [])],
    })
    this.child = child
    if (this.enableFmp4Stream) {
      child.stdout?.on('data', chunk => {
        if (this.stopped) return
        this.fmp4.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      })
    }
    let stderrTail = ''
    child.stderr?.on?.('data', chunk => {
      stderrTail = (stderrTail + String(chunk)).slice(-2048)
    })
    child.stderr?.resume()
    child.once('error', error => {
      this.requestRebuild('muxer-exited', error.message)
    })
    child.once('close', code => {
      this.childExited = true
      if (!this.stopped) this.requestRebuild('muxer-exited', `code=${code} ${stderrTail.trim()}`.trim())
    })

    const videoPipe = child.stdin
    const audioPipe = dual ? (this.transportHandle?.audio ?? (child.stdio?.[3] as Writable | undefined)) : undefined
    if (!videoPipe || (dual && !audioPipe)) {
      await this.stop()
      throw new Error('cast muxer pipes unavailable')
    }
    videoPipe.on('error', () => {})
    audioPipe?.on('error', () => {})

    this.unsubscribeSnapshots = this.options.bufferSource.subscribeSnapshots(() => {
      this.wakeSegmentWaiters()
    })

    this.feedTasks = dual
      ? [
        this.feedRole(
          this.videoRole,
          this.options.plan.videoGeneration,
          this.options.plan.videoStartSequence,
          videoPipe,
        ),
        this.feedRole(
          this.audioRole,
          this.options.plan.audioGeneration,
          this.options.plan.audioStartSequence,
          audioPipe!,
        ),
      ]
      : [
        this.feedRole(
          this.videoRole,
          this.options.plan.videoGeneration,
          this.options.plan.videoStartSequence,
          videoPipe,
        ),
      ]
    this.schedulePoll()
    return compatibility
  }

  /**
   * Flush and close both input pipes gracefully so FFmpeg finishes writing any buffered
   * output segments and closes cleanly. Primarily used by deterministic offline tests.
   */
  async finishInputs(timeoutMs = 10_000): Promise<void> {
    this.abort.abort()
    this.wakeSegmentWaiters()
    await Promise.allSettled(this.feedTasks)
    const videoPipe = this.child?.stdin
    const audioPipe = this.transportHandle?.audio ?? (this.child?.stdio?.[3] as Writable | undefined)
    try { videoPipe?.end() } catch {}
    try { audioPipe?.end() } catch {}
    if (this.child && !this.childExited) {
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, timeoutMs)
        this.child!.once('close', () => { clearTimeout(timer); resolve() })
      })
    }
    await this.refreshOutput()
  }

  /**
   * Stream complete, sealed MPEG-TS segments starting from the latest complete segment
   * so new clients/reconnects always start on a keyframe + PAT/PMT boundary.
   */
  async *streamCompleteTsSegments(signal: AbortSignal): AsyncGenerator<Buffer, void, void> {
    if (this.outputContainerValue !== 'mpegts') {
      throw new Error('TS stream endpoint is only available when cast output is MPEG-TS')
    }
    while (!signal.aborted && !this.stopped && this.segments.length === 0) {
      await this.waitForOutputUpdate(signal)
    }
    if (signal.aborted || this.stopped || this.segments.length === 0) return

    let nextSeq = this.segments.at(-1)!.sequence
    while (!signal.aborted && !this.stopped) {
      const candidate = this.segments.find(segment => segment.sequence === nextSeq)
      if (!candidate) {
        const earliest = this.segments[0]
        if (earliest && nextSeq < earliest.sequence) {
          // Client fell behind the rolling window; jump to the newest complete segment.
          nextSeq = this.segments.at(-1)!.sequence
          continue
        }
        await this.waitForOutputUpdate(signal)
        continue
      }
      try {
        const bytes = await readFile(candidate.filePath)
        if (signal.aborted) return
        yield bytes
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          nextSeq = this.segments.at(-1)?.sequence ?? nextSeq + 1
          continue
        }
        throw error
      }
      nextSeq = candidate.sequence + 1
    }
  }

  async stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise
    this.stopped = true
    this.stopPromise = (async () => {
      this.abort.abort()
      if (this.pollTimer !== undefined) clearTimeout(this.pollTimer)
      this.unsubscribeSnapshots?.()
      this.unsubscribeSnapshots = undefined
      this.wakeSegmentWaiters()
      this.wakeOutputWaiters()
      this.fmp4.close()
      this.transportHandle?.close()
      if (this.child && !this.childExited) {
        await (this.options.killTree ?? killProcessTree)(this.child).catch(() => {})
      }
      await Promise.allSettled(this.feedTasks)
      await this.refreshPromise?.catch(() => {})
      await this.directoryCreation?.catch(() => {})
      if (!this.options.keepDirectoryOnStop) {
        await rm(this.directory, { recursive: true, force: true }).catch(() => {})
      }
    })()
    return this.stopPromise
  }

  private requestRebuild(reason: CastRebuildReason, detail?: string): void {
    if (this.stopped || this.rebuildEmitted) return
    this.rebuildEmitted = true
    this.abort.abort()
    this.wakeSegmentWaiters()
    try {
      this.options.onRebuildNeeded?.(reason, detail)
    } catch {
      /* Isolate rebuild callback errors. */
    }
  }

  private wakeSegmentWaiters(): void {
    for (const wake of this.segmentWaiters.values()) wake()
    this.segmentWaiters.clear()
  }

  private wakeOutputWaiters(): void {
    for (const wake of this.outputWaiters.values()) wake()
    this.outputWaiters.clear()
  }

  private waitForSegmentUpdate(): Promise<void> {
    if (this.abort.signal.aborted || this.stopped) return Promise.resolve()
    return new Promise<void>(resolve => {
      const done = () => {
        this.abort.signal.removeEventListener('abort', done)
        this.segmentWaiters.delete(done)
        resolve()
      }
      this.segmentWaiters.add(done)
      this.abort.signal.addEventListener('abort', done, { once: true })
    })
  }

  private waitForOutputUpdate(signal: AbortSignal): Promise<void> {
    if (signal.aborted || this.stopped) return Promise.resolve()
    return new Promise<void>(resolve => {
      const done = () => {
        signal.removeEventListener('abort', done)
        this.outputWaiters.delete(done)
        resolve()
      }
      this.outputWaiters.add(done)
      signal.addEventListener('abort', done, { once: true })
    })
  }

  private async feedRole(
    role: Role,
    expectedGeneration: string,
    startSequence: number,
    pipe: Writable,
  ): Promise<void> {
    let nextSequence = startSequence
    let sentInit: string | undefined

    while (!this.abort.signal.aborted && !this.stopped) {
      const snapshot = this.options.bufferSource.snapshot(role)
      if (!snapshot || snapshot.generation !== expectedGeneration) {
        this.requestRebuild('generation-changed', `${role} generation changed`)
        return
      }
      const segment = snapshot.segments.find(item => item.sequence === nextSequence)
      if (!segment) {
        const earliest = snapshot.segments[0]
        if (earliest && nextSequence < earliest.sequence) {
          this.requestRebuild('segment-evicted', `${role} seq ${nextSequence} evicted (earliest ${earliest.sequence})`)
          return
        }
        await this.waitForSegmentUpdate()
        continue
      }
      // A fresh FFmpeg input can start at a discontinuity; an open input cannot cross it.
      if (segment.discontinuity && nextSequence > startSequence) {
        this.requestRebuild('discontinuity', `${role} discontinuity at seq ${nextSequence}`)
        return
      }
      try {
        if (segment.init && segment.init !== sentInit) {
          const initBytes = await readFile(path.join(snapshot.directory, segment.init))
          await writeWithBackpressure(pipe, initBytes, this.abort.signal)
          sentInit = segment.init
        }
        // Short-lived readFile closes the OS file descriptor immediately before waiting on
        // FFmpeg pipe backpressure, preventing EBUSY during BufferManager eviction/cleanup.
        const segBytes = await readFile(path.join(snapshot.directory, segment.uri))
        await writeWithBackpressure(pipe, segBytes, this.abort.signal)
      } catch (error) {
        if (this.abort.signal.aborted || this.stopped) return
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'ENOENT') {
          this.requestRebuild('segment-evicted', `${role} segment ${segment.uri} disappeared before read`)
        } else {
          this.requestRebuild('pipe-error', `${role}: ${error instanceof Error ? error.message : String(error)}`)
        }
        return
      }
      nextSequence += 1
    }
  }

  private schedulePoll(): void {
    if (this.stopped) return
    this.pollTimer = setTimeout(() => {
      void this.refreshOutput().finally(() => {
        if (!this.stopped) this.schedulePoll()
      })
    }, this.pollIntervalMs)
  }

  private refreshOutput(): Promise<void> {
    if (this.refreshPromise) return this.refreshPromise
    this.refreshPromise = this.readAndPublishOutput().finally(() => {
      this.refreshPromise = undefined
    })
    return this.refreshPromise
  }

  private async readAndPublishOutput(): Promise<void> {
    const manifestPath = path.join(this.directory, `raw_${this.runId}.m3u8`)
    let raw: string
    try {
      if ((await stat(manifestPath)).size > MAX_MANIFEST_BYTES) return
      raw = await readFile(manifestPath, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      return
    }
    let parsed: { sequence: number; segments: HlsSegment[] }
    try {
      parsed = parseHlsSegments(raw)
    } catch {
      return
    }
    let added = false
    for (let index = 0; index < parsed.segments.length; index++) {
      const rawSeq = parsed.sequence + index
      if (rawSeq <= this.lastRawSequence) continue
      const segment = parsed.segments[index]!
      const filePath = path.join(this.directory, segment.uri)
      try {
        const info = await stat(filePath)
        if (!info.isFile() || info.size === 0) continue
      } catch {
        continue
      }
      const isFirstSegmentOfRun = this.lastRawSequence < 0
      this.segments.push({
        ...segment,
        discontinuity: Boolean(segment.discontinuity || (isFirstSegmentOfRun && this.startWithDiscontinuity)),
        sequence: this.nextSequence++,
        filePath,
      })
      this.totalEmittedDurationSeconds += segment.duration
      if (segment.programDateTime) {
        const pdtStart = Date.parse(segment.programDateTime)
        if (Number.isFinite(pdtStart)) {
          this.lastSegmentEndPdtMs = pdtStart + segment.duration * 1_000
        }
      }
      this.lastRawSequence = rawSeq
      added = true
    }

    const now = Date.now()
    if (added) {
      let total = this.segments.reduce((sum, item) => sum + item.duration, 0)
      while (this.segments.length > 3 && total - this.segments[0]!.duration >= this.retainSeconds) {
        const removed = this.segments.shift()!
        total -= removed.duration
        if (removed.discontinuity) this.removedDiscontinuities++
        this.discarded.push({ uri: removed.uri, deleteAfter: now + this.deleteGraceMs })
        if (
          removed.init
          && !this.segments.some(item => item.init === removed.init)
          && !this.discarded.some(item => item.uri === removed.init)
        ) {
          this.discarded.push({ uri: removed.init, deleteAfter: now + this.deleteGraceMs })
        }
      }
      await this.publishManifest()
      const snapshot = this.outputSnapshot()
      if (snapshot) {
        this.wakeOutputWaiters()
        try { this.options.onOutput?.(snapshot) } catch { /* Isolate observer errors. */ }
      }
    }

    const readyToDelete = this.discarded.filter(item => item.deleteAfter <= now)
    this.discarded = this.discarded.filter(item => item.deleteAfter > now)
    await Promise.all(readyToDelete.map(item => rm(path.join(this.directory, item.uri), { force: true }).catch(() => {})))
  }

  private async publishManifest(): Promise<void> {
    const target = Math.max(2, ...this.segments.map(segment => Math.ceil(segment.duration)))
    const isFmp4 = this.segments.some(item => Boolean(item.init))
    const lines = [
      '#EXTM3U',
      `#EXT-X-VERSION:${isFmp4 ? 7 : 3}`,
      '#EXT-X-INDEPENDENT-SEGMENTS',
      ...(this.segments.length >= 3 ? ['#EXT-X-START:TIME-OFFSET=-4.0,PRECISE=YES'] : []),
      `#EXT-X-TARGETDURATION:${target}`,
      `#EXT-X-MEDIA-SEQUENCE:${this.segments[0]?.sequence ?? this.nextSequence}`,
      `#EXT-X-DISCONTINUITY-SEQUENCE:${this.removedDiscontinuities}`,
    ]
    let currentInit: string | undefined
    for (const segment of this.segments) {
      if (segment.discontinuity) lines.push('#EXT-X-DISCONTINUITY')
      if (segment.init && segment.init !== currentInit) {
        lines.push(`#EXT-X-MAP:URI="${segment.init}"`)
        currentInit = segment.init
      }
      if (segment.programDateTime) lines.push(`#EXT-X-PROGRAM-DATE-TIME:${segment.programDateTime}`)
      lines.push(`#EXTINF:${segment.duration.toFixed(6)},`, segment.uri)
    }
    const temporary = path.join(this.directory, 'index.m3u8.tmp')
    await writeFile(temporary, `${lines.join('\n')}\n`, { mode: 0o600 })
    for (let attempt = 0; attempt <= PUBLISH_RETRY_MS.length; attempt++) {
      try {
        await rename(temporary, path.join(this.directory, 'index.m3u8'))
        return
      } catch (error) {
        const delay = PUBLISH_RETRY_MS[attempt]
        if (delay === undefined || !['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '')) {
          throw error
        }
        await new Promise<void>(resolve => setTimeout(resolve, delay))
      }
    }
  }
}
