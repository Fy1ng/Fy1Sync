import { open, rename, rm, writeFile, type FileHandle } from 'node:fs/promises'
import path from 'node:path'

export interface Mp4TrackInfo {
  id: number
  kind: 'video' | 'audio' | 'other'
  timescale: number
  defaultSampleDuration?: number
  defaultSampleSize?: number
  defaultSampleFlags?: number
}

export interface ParsedMoovMetadata {
  tracks: ReadonlyMap<number, Mp4TrackInfo>
  hasVideo: boolean
  hasAudio: boolean
  videoTrackIds: readonly number[]
  audioTrackIds: readonly number[]
}

export interface ParsedMoofMetadata {
  hasVideo: boolean
  hasAudio: boolean
  isVideoKeyframe: boolean
  videoFrameCount: number
  audioSampleCount: number
  videoDurationSeconds: number | null
  audioDurationSeconds: number | null
  /** Effective media duration for EXT-X-PART (video when present, else audio). */
  durationSeconds: number
  /** Highest observed decode/presentation timestamp in microseconds for progress reporting. */
  outTimeUs: number | null
  /** True when every traf uses relative offsets compatible with standalone part slicing. */
  relocatable: boolean
}

export interface LlhlsPartRecord {
  readonly sequence: number
  readonly partIndex: number
  readonly uri: string
  readonly duration: number
  readonly independent: boolean
  readonly byteOffset: number
  readonly byteLength: number
  /** Backing sealed segment filename once its parent GOP seals on disk. */
  segmentUri?: string
}

export interface LlhlsPublishedPart extends LlhlsPartRecord {
  readonly bytes: Uint8Array<ArrayBuffer>
}

export interface LlhlsSealedSegment {
  readonly sequence: number
  readonly uri: string
  readonly init: string
  readonly duration: number
  readonly programDateTime: string
  readonly byteLength: number
  readonly parts: readonly LlhlsPartRecord[]
}

export interface LlhlsSegmenterCallbacks {
  onInit?: (info: { uri: string; bytes: Uint8Array<ArrayBuffer>; meta: ParsedMoovMetadata }) => void | Promise<void>
  onProgress?: (info: { hasVideo: boolean; audioOnly: boolean; frames: number; outTimeUs: number; bytes: number }) => void
  onPart?: (part: LlhlsPublishedPart) => void | Promise<void>
  onSegmentSealed?: (segment: LlhlsSealedSegment) => void | Promise<void>
  /** Invoked when uncompleted queued disk-write bytes cross high/low backpressure watermarks. */
  onBackpressureChange?: (paused: boolean) => void
  /** Invoked after each queued disk write finishes so callers can distinguish slow-advancing vs wedged disks. */
  onWriteProgress?: (atMs: number) => void
  onError?: (reason: string) => void
}

export interface LlhlsSegmenterOptions {
  runId: number
  directory: string
  /** Initial segment media sequence; defaults to 1 to avoid hls.js 1.6 falsy endSN=0 blocking-reload bug. */
  startSequence?: number
  /** Target segment seal duration in seconds for audio-only streams (default 2.0 s). */
  audioSealSeconds?: number
  /** Hard upper bound on a single unsealed open GOP's media duration (default 18.0 s). */
  maxOpenSegmentDurationSeconds?: number
  /** Hard upper bound on a single unsealed open GOP's total byte size (default 64 MiB). */
  maxOpenSegmentBytes?: number
  /** Max single ISO BMFF top-level box size / pending framing buffer (default 16 MiB). */
  maxBoxBytes?: number
  /** Uncompleted queued disk-write byte threshold to engage stdout backpressure (default 16 MiB). */
  highWatermarkBytes?: number
  /** Uncompleted queued disk-write byte threshold to release stdout backpressure (default 8 MiB). */
  lowWatermarkBytes?: number
  /** Clock provider for deterministic tests. */
  now?: () => number
  callbacks: LlhlsSegmenterCallbacks
}

interface ChildBox {
  type: string
  start: number
  end: number
  headerSize: number
}

interface OpenSegmentState {
  sequence: number
  segmentUri: string
  tempPath: string
  handle?: FileHandle
  byteOffset: number
  duration: number
  parts: LlhlsPartRecord[]
  startedAtMs: number
}

const DEFAULT_AUDIO_SEAL_SECONDS = 2.0
const DEFAULT_MAX_OPEN_DURATION_SECONDS = 18.0
const DEFAULT_MAX_OPEN_BYTES = 64 * 1024 * 1024
const DEFAULT_MAX_BOX_BYTES = 16 * 1024 * 1024
const MIN_PART_DURATION_SECONDS = 0.001
const MAX_PART_DURATION_SECONDS = 10.0
const RENAME_RETRY_MS = [10, 25, 50, 100, 150] as const
const TRANSIENT_FS_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])

const ALLOWED_TOP_LEVEL_BOXES = new Set([
  'ftyp', 'moov', 'moof', 'mdat', 'styp', 'sidx', 'free', 'skip', 'mfra', 'prft', 'emsg',
])

function readFourCC(buf: Buffer, offset: number): string {
  return buf.toString('ascii', offset, offset + 4)
}

function isPrintableFourCC(buf: Buffer, offset: number): boolean {
  if (offset + 4 > buf.length) return false
  for (let i = 0; i < 4; i++) {
    const code = buf[offset + i]!
    if (code < 0x20 || code > 0x7e) return false
  }
  return true
}

function walkChildBoxes(buf: Buffer, start: number, end: number): ChildBox[] {
  const result: ChildBox[] = []
  let offset = start
  while (offset + 8 <= end) {
    let size = buf.readUInt32BE(offset)
    const type = readFourCC(buf, offset + 4)
    let headerSize = 8
    if (size === 1) {
      if (offset + 16 > end) break
      const wide = buf.readBigUInt64BE(offset + 8)
      if (wide > BigInt(Number.MAX_SAFE_INTEGER)) break
      size = Number(wide)
      headerSize = 16
    } else if (size === 0) {
      size = end - offset
    }
    if (size < headerSize || offset + size > end) break
    result.push({ type, start: offset, end: offset + size, headerSize })
    offset += size
  }
  return result
}

/**
 * Parse a `moov` box to extract per-track IDs, media kinds, timescales, and `mvex/trex` defaults.
 */
export function parseMoovMetadata(moov: Buffer): ParsedMoovMetadata {
  const tracks = new Map<number, Mp4TrackInfo>()
  const trexDefaults = new Map<number, { defaultSampleDuration: number; defaultSampleSize: number; defaultSampleFlags: number }>()

  for (const box of walkChildBoxes(moov, 8, moov.length)) {
    if (box.type === 'mvex') {
      for (const mv of walkChildBoxes(moov, box.start + box.headerSize, box.end)) {
        const payload = mv.start + mv.headerSize
        if (mv.type === 'trex' && mv.end - payload >= 24) {
          const trackId = moov.readUInt32BE(payload + 4)
          trexDefaults.set(trackId, {
            defaultSampleDuration: moov.readUInt32BE(payload + 12),
            defaultSampleSize: moov.readUInt32BE(payload + 16),
            defaultSampleFlags: moov.readUInt32BE(payload + 20),
          })
        }
      }
      continue
    }
    if (box.type !== 'trak') continue
    let id = 0
    let kind: Mp4TrackInfo['kind'] = 'other'
    let timescale = 90_000
    for (const child of walkChildBoxes(moov, box.start + box.headerSize, box.end)) {
      const payload = child.start + child.headerSize
      if (child.type === 'tkhd' && child.end - payload >= 20) {
        const version = moov[payload]!
        if (version === 1 && child.end - payload >= 24) {
          id = moov.readUInt32BE(payload + 20)
        } else if (version === 0) {
          id = moov.readUInt32BE(payload + 12)
        }
      } else if (child.type === 'mdia') {
        for (const mdiaChild of walkChildBoxes(moov, payload, child.end)) {
          const mp = mdiaChild.start + mdiaChild.headerSize
          if (mdiaChild.type === 'mdhd' && mdiaChild.end - mp >= 20) {
            const version = moov[mp]!
            const ts = version === 1 && mdiaChild.end - mp >= 24
              ? moov.readUInt32BE(mp + 20)
              : moov.readUInt32BE(mp + 12)
            if (ts > 0) timescale = ts
          } else if (mdiaChild.type === 'hdlr' && mdiaChild.end - mp >= 12) {
            const handler = readFourCC(moov, mp + 8)
            if (handler === 'vide') kind = 'video'
            else if (handler === 'soun') kind = 'audio'
          }
        }
      }
    }
    if (id > 0) {
      tracks.set(id, { id, kind, timescale })
    }
  }

  for (const [id, info] of tracks) {
    const defaults = trexDefaults.get(id)
    if (defaults) {
      info.defaultSampleDuration = defaults.defaultSampleDuration
      info.defaultSampleSize = defaults.defaultSampleSize
      info.defaultSampleFlags = defaults.defaultSampleFlags
    }
  }

  const videoTrackIds: number[] = []
  const audioTrackIds: number[] = []
  for (const info of tracks.values()) {
    if (info.kind === 'video') videoTrackIds.push(info.id)
    else if (info.kind === 'audio') audioTrackIds.push(info.id)
  }
  return {
    tracks,
    hasVideo: videoTrackIds.length > 0,
    hasAudio: audioTrackIds.length > 0,
    videoTrackIds,
    audioTrackIds,
  }
}

/**
 * Parse a `moof` box against `moov` track metadata to extract accurate per-track durations,
 * B-frame presentation timeline progress, strict video sync-sample (IDR) detection, and
 * relocatability checks.
 */
export function parseMoofMetadata(moof: Buffer, moovMeta: ParsedMoovMetadata): ParsedMoofMetadata {
  let hasVideo = false
  let hasAudio = false
  let isVideoKeyframe = false
  let videoFrameCount = 0
  let audioSampleCount = 0
  let videoDurationSeconds: number | null = null
  let audioDurationSeconds: number | null = null
  let maxEndSeconds: number | null = null
  let relocatable = true

  for (const box of walkChildBoxes(moof, 8, moof.length)) {
    if (box.type !== 'traf') continue
    let trackId = 0
    let tfhdDefaultDuration: number | undefined
    let tfhdDefaultFlags: number | undefined
    let baseDecodeTicks: number | null = null
    let trafSampleCount = 0
    let trafDurationTicks = 0
    let firstSampleFlags: number | undefined
    let maxPtsEndTicks: number | null = null

    for (const child of walkChildBoxes(moof, box.start + box.headerSize, box.end)) {
      const payload = child.start + child.headerSize
      if (child.type === 'tfhd' && child.end - payload >= 8) {
        const flags = (moof[payload + 1]! << 16) | (moof[payload + 2]! << 8) | moof[payload + 3]!
        trackId = moof.readUInt32BE(payload + 4)
        let cursor = payload + 8
        if (flags & 0x000001) {
          // Absolute base_data_offset breaks standalone slicing of concatenated parts.
          relocatable = false
          cursor += 8
        }
        if (flags & 0x000002) cursor += 4 // sample_description_index
        if ((flags & 0x000008) && cursor + 4 <= child.end) {
          tfhdDefaultDuration = moof.readUInt32BE(cursor)
          cursor += 4
        }
        if (flags & 0x000010) cursor += 4 // default_sample_size
        if ((flags & 0x000020) && cursor + 4 <= child.end) {
          tfhdDefaultFlags = moof.readUInt32BE(cursor)
          cursor += 4
        }
      } else if (child.type === 'tfdt' && child.end - payload >= 8) {
        const version = moof[payload]!
        if (version === 1 && child.end - payload >= 12) {
          const big = moof.readBigUInt64BE(payload + 4)
          baseDecodeTicks = Number(big)
        } else {
          baseDecodeTicks = moof.readUInt32BE(payload + 4)
        }
      } else if (child.type === 'trun' && child.end - payload >= 8) {
        const version = moof[payload]!
        const flags = (moof[payload + 1]! << 16) | (moof[payload + 2]! << 8) | moof[payload + 3]!
        const sampleCount = moof.readUInt32BE(payload + 4)
        let cursor = payload + 8
        if (flags & 0x000001) cursor += 4 // data_offset
        if ((flags & 0x000004) && cursor + 4 <= child.end) {
          firstSampleFlags = moof.readUInt32BE(cursor)
          cursor += 4
        }
        const track = moovMeta.tracks.get(trackId)
        const fallbackDuration = tfhdDefaultDuration ?? track?.defaultSampleDuration ?? 0
        let dts = baseDecodeTicks !== null ? baseDecodeTicks + trafDurationTicks : trafDurationTicks

        for (let i = 0; i < sampleCount; i++) {
          let sampleDur = fallbackDuration
          if (flags & 0x000100) {
            if (cursor + 4 > child.end) break
            sampleDur = moof.readUInt32BE(cursor)
            cursor += 4
          }
          if (flags & 0x000200) {
            if (cursor + 4 > child.end) break
            cursor += 4 // sample_size
          }
          if (flags & 0x000400) {
            if (cursor + 4 > child.end) break
            const sampleFlags = moof.readUInt32BE(cursor)
            cursor += 4
            if (trafSampleCount === 0 && i === 0 && firstSampleFlags === undefined) {
              firstSampleFlags = sampleFlags
            }
          }
          let cto = 0
          if (flags & 0x000800) {
            if (cursor + 4 > child.end) break
            cto = version === 0 ? moof.readUInt32BE(cursor) : moof.readInt32BE(cursor)
            cursor += 4
          }
          const ptsEnd = dts + cto + sampleDur
          if (maxPtsEndTicks === null || ptsEnd > maxPtsEndTicks) maxPtsEndTicks = ptsEnd
          dts += sampleDur
          trafDurationTicks += sampleDur
          trafSampleCount += 1
        }
      }
    }

    const track = moovMeta.tracks.get(trackId)
    if (!track || track.timescale <= 0) continue
    const durationSec = trafDurationTicks / track.timescale
    const endSec = maxPtsEndTicks !== null ? maxPtsEndTicks / track.timescale : null
    if (endSec !== null && Number.isFinite(endSec) && (maxEndSeconds === null || endSec > maxEndSeconds)) {
      maxEndSeconds = endSec
    }

    if (track.kind === 'video') {
      hasVideo = true
      videoFrameCount += trafSampleCount
      videoDurationSeconds = (videoDurationSeconds ?? 0) + durationSec
      const effectiveFlags = firstSampleFlags ?? tfhdDefaultFlags ?? track.defaultSampleFlags
      // ISO 14496-12: bit 16 (0x00010000) is sample_is_non_sync_sample (0 => sync/IDR keyframe).
      // Never assume missing flags indicate a random-access point.
      if (trafSampleCount > 0 && effectiveFlags !== undefined && (effectiveFlags & 0x00010000) === 0) {
        isVideoKeyframe = true
      }
    } else if (track.kind === 'audio') {
      hasAudio = true
      audioSampleCount += trafSampleCount
      audioDurationSeconds = (audioDurationSeconds ?? 0) + durationSec
    }
  }

  const rawDuration = videoDurationSeconds !== null && videoDurationSeconds > 0
    ? videoDurationSeconds
    : (audioDurationSeconds !== null && audioDurationSeconds > 0 ? audioDurationSeconds : 0)

  return {
    hasVideo,
    hasAudio,
    isVideoKeyframe,
    videoFrameCount,
    audioSampleCount,
    videoDurationSeconds,
    audioDurationSeconds,
    durationSeconds: rawDuration,
    outTimeUs: maxEndSeconds !== null && Number.isFinite(maxEndSeconds) && maxEndSeconds >= 0
      ? Math.round(maxEndSeconds * 1_000_000)
      : null,
    relocatable,
  }
}

async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(from, to)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? ''
      const delay = RENAME_RETRY_MS[attempt]
      if (delay === undefined || !TRANSIENT_FS_CODES.has(code)) throw error
      await new Promise<void>(resolve => setTimeout(resolve, delay))
    }
  }
}

/**
 * Streaming CMAF / fMP4 segmenter that consumes FFmpeg's continuous `pipe:1` fMP4 output,
 * emits sub-second LL-HLS partial segments in real time, and incrementally archives each
 * GOP into a single private temp file that atomically renames to a sealed `.m4s` DVR segment.
 */
const DEFAULT_HIGH_WATERMARK_BYTES = 16 * 1024 * 1024
const DEFAULT_LOW_WATERMARK_BYTES = 8 * 1024 * 1024

export class LlhlsSegmenter {
  private readonly runId: number
  private readonly directory: string
  private readonly initUri: string
  private readonly audioSealSeconds: number
  private readonly maxOpenSegmentDurationSeconds: number
  private readonly maxOpenSegmentBytes: number
  private readonly maxBoxBytes: number
  private readonly highWatermarkBytes: number
  private readonly lowWatermarkBytes: number
  private readonly now: () => number
  private readonly callbacks: LlhlsSegmenterCallbacks

  private pendingChunks: Buffer[] = []
  private pendingHeadOffset = 0
  private pendingBytes = 0
  private ftypBox: Buffer | null = null
  private moovMeta: ParsedMoovMetadata | null = null
  private initEmitted = false
  private pendingMoof: { data: Buffer; meta: ParsedMoofMetadata } | null = null
  private nextSequence: number
  private openSegment: OpenSegmentState | null = null
  private totalFrames = 0
  private totalBytes = 0
  private lastOutTimeUs = -1
  private seenVideoKeyframe = false
  private failed = false
  private closed = false
  private queuedWriteBytes = 0
  private backpressured = false
  private queueWedged = false
  private opQueue: Promise<void> = Promise.resolve()

  constructor(options: LlhlsSegmenterOptions) {
    this.runId = options.runId
    this.directory = options.directory
    this.initUri = `init_${options.runId}.mp4`
    this.nextSequence = Math.max(1, options.startSequence ?? 1)
    this.audioSealSeconds = options.audioSealSeconds ?? DEFAULT_AUDIO_SEAL_SECONDS
    this.maxOpenSegmentDurationSeconds = options.maxOpenSegmentDurationSeconds ?? DEFAULT_MAX_OPEN_DURATION_SECONDS
    this.maxOpenSegmentBytes = options.maxOpenSegmentBytes ?? DEFAULT_MAX_OPEN_BYTES
    this.maxBoxBytes = options.maxBoxBytes ?? DEFAULT_MAX_BOX_BYTES
    this.highWatermarkBytes = Math.max(1024, Math.floor(options.highWatermarkBytes ?? DEFAULT_HIGH_WATERMARK_BYTES))
    const rawLow = options.lowWatermarkBytes ?? Math.min(DEFAULT_LOW_WATERMARK_BYTES, Math.floor(this.highWatermarkBytes / 2))
    this.lowWatermarkBytes = Math.max(0, Math.min(this.highWatermarkBytes - 1, Math.floor(rawLow)))
    this.now = options.now ?? Date.now
    this.callbacks = options.callbacks
  }

  get currentOpenSequence(): number {
    return this.openSegment ? this.openSegment.sequence : this.nextSequence
  }

  get hasInitialized(): boolean {
    return this.initEmitted
  }

  /** Total bytes belonging to queued, not-yet-completed disk write tasks. */
  get pendingWriteBytes(): number {
    return this.queuedWriteBytes
  }

  get isBackpressured(): boolean {
    return this.backpressured
  }

  private clearPendingChunks(): void {
    this.pendingChunks = []
    this.pendingHeadOffset = 0
    this.pendingBytes = 0
  }

  private peekBytes(length: number): Buffer {
    const first = this.pendingChunks[0]!
    const availableInFirst = first.length - this.pendingHeadOffset
    if (availableInFirst >= length) {
      return first.subarray(this.pendingHeadOffset, this.pendingHeadOffset + length)
    }
    const header = Buffer.allocUnsafe(length)
    let copied = 0
    for (let i = 0; i < this.pendingChunks.length && copied < length; i++) {
      const chunk = this.pendingChunks[i]!
      const start = i === 0 ? this.pendingHeadOffset : 0
      const take = Math.min(length - copied, chunk.length - start)
      chunk.copy(header, copied, start, start + take)
      copied += take
    }
    return header
  }

  private takeBytes(length: number): Buffer {
    const first = this.pendingChunks[0]!
    const availableInFirst = first.length - this.pendingHeadOffset
    if (availableInFirst >= length) {
      const out = Buffer.from(first.subarray(this.pendingHeadOffset, this.pendingHeadOffset + length))
      this.pendingHeadOffset += length
      this.pendingBytes -= length
      if (this.pendingHeadOffset >= first.length) {
        this.pendingChunks.shift()
        this.pendingHeadOffset = 0
      }
      return out
    }
    const out = Buffer.allocUnsafe(length)
    let copied = 0
    while (copied < length) {
      const head = this.pendingChunks[0]!
      const avail = head.length - this.pendingHeadOffset
      const take = Math.min(length - copied, avail)
      head.copy(out, copied, this.pendingHeadOffset, this.pendingHeadOffset + take)
      copied += take
      this.pendingHeadOffset += take
      this.pendingBytes -= take
      if (this.pendingHeadOffset >= head.length) {
        this.pendingChunks.shift()
        this.pendingHeadOffset = 0
      }
    }
    return out
  }

  /** Feed raw stdout bytes from FFmpeg (`pipe:1`). */
  push(chunk: Buffer): void {
    if (this.closed || this.failed || chunk.length === 0) return
    this.totalBytes += chunk.length
    this.pendingChunks.push(chunk)
    this.pendingBytes += chunk.length

    if (this.pendingBytes > this.maxBoxBytes * 2) {
      this.fail('fmp4-pending-overflow')
      return
    }

    while (!this.closed && !this.failed && this.pendingBytes >= 8) {
      const head8 = this.peekBytes(8)
      if (!isPrintableFourCC(head8, 4)) {
        this.fail('fmp4-invalid-fourcc')
        return
      }
      let size = head8.readUInt32BE(0)
      const type = readFourCC(head8, 4)
      let headerSize = 8
      if (size === 1) {
        if (this.pendingBytes < 16) break
        const head16 = this.peekBytes(16)
        const wide = head16.readBigUInt64BE(8)
        if (wide > BigInt(this.maxBoxBytes)) {
          this.fail('fmp4-box-too-large')
          return
        }
        size = Number(wide)
        headerSize = 16
      }
      if (size < headerSize || size > this.maxBoxBytes || !ALLOWED_TOP_LEVEL_BOXES.has(type)) {
        this.fail(`fmp4-invalid-box:${type}:${size}`)
        return
      }
      if (this.pendingBytes < size) break
      const data = this.takeBytes(size)
      this.handleTopLevelBox(type, data)
    }
  }

  /** Wait for all queued disk writes and seal/callbacks to settle, sealing the final open segment if valid. */
  async finish(sealTrailing = true, timeoutMs?: number): Promise<void> {
    if (this.closed) {
      await this.awaitQueue(timeoutMs)
      return
    }
    this.enqueue(async () => {
      if (
        sealTrailing
        && !this.failed
        && !this.closed
        && this.openSegment
        && this.openSegment.parts.length > 0
        && this.openSegment.duration >= MIN_PART_DURATION_SECONDS
      ) {
        await this.sealActiveOpenSegment()
      } else {
        await this.discardOpenSegment()
      }
    })
    const completed = await this.awaitQueue(timeoutMs)
    this.closed = true
    this.clearPendingChunks()
    this.pendingMoof = null
    this.releaseBackpressure()
    if (!completed) {
      // Ensure any open segment created/written by an in-flight task is still closed and removed once it unwinds.
      this.enqueue(async () => {
        await this.discardOpenSegment()
      })
    }
  }

  /** Immediately cancel future parsing and clean up any unpublished open segment file handle. */
  async abort(timeoutMs?: number): Promise<void> {
    if (this.closed) {
      if (this.queueWedged) return
      await this.awaitQueue(timeoutMs)
      return
    }
    this.closed = true
    this.clearPendingChunks()
    this.pendingMoof = null
    this.releaseBackpressure()
    this.enqueue(async () => {
      await this.discardOpenSegment()
    })
    await this.awaitQueue(timeoutMs)
  }

  private async awaitQueue(timeoutMs?: number): Promise<boolean> {
    if (timeoutMs === undefined || timeoutMs <= 0) {
      await this.opQueue
      return true
    }
    if (this.queueWedged) return false
    let timer: ReturnType<typeof setTimeout> | null = null
    let settled = false
    try {
      await Promise.race([
        this.opQueue.then(() => { settled = true }),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs)
        }),
      ])
      if (!settled) this.queueWedged = true
      return settled
    } finally {
      if (timer !== null) clearTimeout(timer)
    }
  }

  private adjustQueuedWriteBytes(delta: number): void {
    this.queuedWriteBytes = Math.max(0, this.queuedWriteBytes + delta)
    if (this.closed || this.failed) return
    if (!this.backpressured && this.queuedWriteBytes >= this.highWatermarkBytes) {
      this.backpressured = true
      try { this.callbacks.onBackpressureChange?.(true) } catch { /* Isolate callback errors. */ }
    } else if (this.backpressured && this.queuedWriteBytes <= this.lowWatermarkBytes) {
      this.backpressured = false
      try { this.callbacks.onBackpressureChange?.(false) } catch { /* Isolate callback errors. */ }
    }
  }

  private releaseBackpressure(): void {
    if (!this.backpressured) return
    this.backpressured = false
    try { this.callbacks.onBackpressureChange?.(false) } catch { /* Isolate callback errors. */ }
  }

  private enqueue(task: () => Promise<void>, queuedBytes = 0): void {
    if (queuedBytes > 0) this.adjustQueuedWriteBytes(queuedBytes)
    this.opQueue = this.opQueue
      .then(async () => {
        try {
          await task()
        } finally {
          if (queuedBytes > 0) this.adjustQueuedWriteBytes(-queuedBytes)
        }
      })
      .catch(error => {
        if (!this.closed && !this.failed) {
          this.fail(error instanceof Error ? error.message : 'fmp4-segmenter-io-error')
        }
      })
  }

  private fail(reason: string): void {
    if (this.failed) return
    this.failed = true
    this.clearPendingChunks()
    this.pendingMoof = null
    this.releaseBackpressure()
    this.enqueue(async () => {
      await this.discardOpenSegment()
    })
    try {
      this.callbacks.onError?.(reason)
    } catch { /* Isolate callback errors. */ }
  }

  private handleTopLevelBox(type: string, data: Buffer): void {
    if (type === 'ftyp') {
      this.ftypBox = data
      return
    }
    if (type === 'moov') {
      const meta = parseMoovMetadata(data)
      if (!meta.hasVideo && !meta.hasAudio) {
        this.fail('fmp4-moov-no-tracks')
        return
      }
      this.moovMeta = meta
      const initLen = (this.ftypBox?.byteLength ?? 0) + data.byteLength
      const initOwned = new Uint8Array(new ArrayBuffer(initLen))
      if (this.ftypBox) {
        initOwned.set(this.ftypBox, 0)
        initOwned.set(data, this.ftypBox.byteLength)
      } else {
        initOwned.set(data, 0)
      }
      const initBuf = Buffer.from(initOwned.buffer, initOwned.byteOffset, initOwned.byteLength)
      this.initEmitted = true
      this.enqueue(async () => {
        if (this.closed || this.failed) return
        const tmpPath = path.join(this.directory, `${this.initUri}.tmp`)
        const finalPath = path.join(this.directory, this.initUri)
        await writeFile(tmpPath, initBuf, { mode: 0o600 })
        if (this.closed || this.failed) {
          await rm(tmpPath, { force: true }).catch(() => {})
          return
        }
        await renameWithRetry(tmpPath, finalPath)
        if (this.closed || this.failed) return
        try { this.callbacks.onWriteProgress?.(this.now()) } catch { /* Isolate callback errors. */ }
        await this.callbacks.onInit?.({ uri: this.initUri, bytes: initOwned, meta })
      }, initBuf.byteLength)
      return
    }
    if (type === 'moof') {
      if (!this.moovMeta) {
        this.fail('fmp4-moof-before-moov')
        return
      }
      const meta = parseMoofMetadata(data, this.moovMeta)
      if (!meta.relocatable) {
        this.fail('fmp4-non-relocatable-tfhd')
        return
      }
      this.pendingMoof = { data, meta }
      return
    }
    if (type === 'mdat' && this.pendingMoof) {
      const { data: moofData, meta } = this.pendingMoof
      this.pendingMoof = null
      const moovMeta = this.moovMeta!
      const fragLen = moofData.byteLength + data.byteLength
      const fragmentOwned = new Uint8Array(new ArrayBuffer(fragLen))
      fragmentOwned.set(moofData, 0)
      fragmentOwned.set(data, moofData.byteLength)
      const fragmentBuf = Buffer.from(fragmentOwned.buffer, fragmentOwned.byteOffset, fragmentOwned.byteLength)

      if (meta.videoFrameCount > 0) this.totalFrames += meta.videoFrameCount
      if (meta.outTimeUs !== null && meta.outTimeUs > this.lastOutTimeUs) {
        this.lastOutTimeUs = meta.outTimeUs
      }
      try {
        this.callbacks.onProgress?.({
          hasVideo: moovMeta.hasVideo && (this.totalFrames > 0 || meta.hasVideo),
          audioOnly: !moovMeta.hasVideo && moovMeta.hasAudio,
          frames: this.totalFrames,
          outTimeUs: Math.max(0, this.lastOutTimeUs),
          bytes: this.totalBytes,
        })
      } catch { /* Isolate progress callback errors. */ }

      // For video streams, drop any leading non-keyframe fragments before the first verified IDR
      // so the very first archived segment and startup playhead always begin on a clean keyframe.
      if (moovMeta.hasVideo && !this.seenVideoKeyframe) {
        if (!meta.isVideoKeyframe) return
        this.seenVideoKeyframe = true
      }

      // Skip degenerate 0-duration fragments that contain neither video nor audio samples.
      if (meta.durationSeconds <= 0 && meta.videoFrameCount === 0 && meta.audioSampleCount === 0) {
        return
      }
      const duration = Math.max(
        MIN_PART_DURATION_SECONDS,
        Math.min(MAX_PART_DURATION_SECONDS, meta.durationSeconds > 0 ? meta.durationSeconds : MIN_PART_DURATION_SECONDS),
      )
      const independent = moovMeta.hasVideo ? meta.isVideoKeyframe : meta.hasAudio

      this.enqueue(async () => {
        if (this.closed || this.failed) return
        const shouldSealBeforeAppend = this.openSegment !== null
          && this.openSegment.parts.length > 0
          && (
            (moovMeta.hasVideo && meta.isVideoKeyframe)
            || (!moovMeta.hasVideo && this.openSegment.duration >= this.audioSealSeconds - 0.05)
          )

        if (shouldSealBeforeAppend) {
          await this.sealActiveOpenSegment()
          if (this.closed || this.failed) return
        }

        const current = await this.ensureOpenSegment()
        if (!current || this.closed || this.failed) {
          await this.discardOpenSegment()
          return
        }

        if (
          current.byteOffset + fragmentBuf.byteLength > this.maxOpenSegmentBytes
          || current.duration + duration > this.maxOpenSegmentDurationSeconds
        ) {
          this.fail('fmp4-open-segment-cap-exceeded')
          return
        }

        const byteOffset = current.byteOffset
        const byteLength = fragmentBuf.byteLength
        await writeAll(current.handle!, fragmentBuf, () => {
          try { this.callbacks.onWriteProgress?.(this.now()) } catch { /* Isolate callback errors. */ }
        })
        if (this.closed || this.failed) {
          await this.discardOpenSegment()
          return
        }

        current.byteOffset += byteLength
        current.duration = roundDuration(current.duration + duration)
        const partIndex = current.parts.length
        const uri = `part_${this.runId}_${current.sequence}_${partIndex}.m4s`
        const record: LlhlsPartRecord = {
          sequence: current.sequence,
          partIndex,
          uri,
          duration: roundDuration(duration),
          independent,
          byteOffset,
          byteLength,
        }
        current.parts.push(record)
        await this.callbacks.onPart?.({ ...record, bytes: fragmentOwned })
      }, fragmentBuf.byteLength)
    }
  }

  private async ensureOpenSegment(): Promise<OpenSegmentState | null> {
    if (this.openSegment) return this.openSegment
    if (this.closed || this.failed) return null
    const sequence = this.nextSequence++
    const segmentUri = `segment_${this.runId}_${String(sequence).padStart(9, '0')}.m4s`
    const tempPath = path.join(this.directory, `${segmentUri}.tmp`)
    const handle = await open(tempPath, 'w', 0o600)
    if (this.closed || this.failed) {
      await handle.close().catch(() => {})
      await rm(tempPath, { force: true }).catch(() => {})
      return null
    }
    const state: OpenSegmentState = {
      sequence,
      segmentUri,
      tempPath,
      handle,
      byteOffset: 0,
      duration: 0,
      parts: [],
      startedAtMs: this.now(),
    }
    this.openSegment = state
    return state
  }

  private async sealActiveOpenSegment(): Promise<void> {
    const active = this.openSegment
    if (!active) return
    this.openSegment = null
    const handle = active.handle
    active.handle = undefined
    if (handle) await handle.close()
    if (this.closed || this.failed || active.parts.length === 0 || active.byteOffset === 0) {
      await rm(active.tempPath, { force: true }).catch(() => {})
      return
    }
    const finalPath = path.join(this.directory, active.segmentUri)
    await renameWithRetry(active.tempPath, finalPath)
    if (this.closed || this.failed) return
    const sealedParts: LlhlsPartRecord[] = active.parts.map(part => ({
      ...part,
      segmentUri: active.segmentUri,
    }))
    await this.callbacks.onSegmentSealed?.({
      sequence: active.sequence,
      uri: active.segmentUri,
      init: this.initUri,
      duration: active.duration,
      programDateTime: new Date(active.startedAtMs).toISOString(),
      byteLength: active.byteOffset,
      parts: sealedParts,
    })
  }

  private async discardOpenSegment(): Promise<void> {
    const active = this.openSegment
    if (!active) return
    this.openSegment = null
    const handle = active.handle
    active.handle = undefined
    if (handle) await handle.close().catch(() => {})
    await rm(active.tempPath, { force: true }).catch(() => {})
  }
}

async function writeAll(handle: FileHandle, data: Buffer, onChunkWritten?: () => void): Promise<void> {
  let offset = 0
  while (offset < data.byteLength) {
    const { bytesWritten } = await handle.write(data, offset, data.byteLength - offset)
    if (bytesWritten <= 0) throw new Error('fmp4-short-disk-write')
    offset += bytesWritten
    onChunkWritten?.()
  }
}

function roundDuration(seconds: number): number {
  return Math.round(seconds * 1_000_000) / 1_000_000
}
