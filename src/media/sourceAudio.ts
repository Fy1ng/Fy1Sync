import type { BufferAppendingData } from 'hls.js'
import { readMp4AudioPackets, readMp4AudioTrack, type AudioPacket, type Mp4AudioTrack } from './mp4Audio'
import { mseAppliesEmptyEdit } from './mseEmptyEdit'

export const SOURCE_AUDIO_RATE = 16000
export interface SourceAudioBlock { start: number; samples: Float32Array }
export type SourceAudioStatus = 'pending' | 'ready' | 'unavailable'
export type SourceAudioListener = (block: SourceAudioBlock | null) => void
interface Segment {
  cc: number
  start: number
  track: Mp4AudioTrack
  packets: AudioPacket[]
  size: number
  duration: number
  decoded?: SourceAudioBlock[]
}

interface DecodedPart { stamp: number; rate: number; samples: Float32Array }

const SINC_TAPS = 12
const MAX_SEGMENT_SECONDS = 80
const MAX_IDLE_RAW_BYTES = 2 * 1024 * 1024
const MAX_ACTIVE_RAW_BYTES = 4 * 1024 * 1024
const MAX_SEGMENTS = 256
const MAX_FRAME_JITTER_SECONDS = 0.035

function hasBox(bytes: Uint8Array, boxType: string): boolean {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let pos = 0
  while (pos + 8 <= view.byteLength) {
    let size = view.getUint32(pos), header = 8
    if (size === 1 && pos + 16 <= view.byteLength) {
      size = Number(view.getBigUint64(pos + 8)); header = 16
    }
    if (size === 0) size = view.byteLength - pos
    if (size < header || pos + size > view.byteLength) return false
    const type = String.fromCharCode(view.getUint8(pos + 4), view.getUint8(pos + 5), view.getUint8(pos + 6), view.getUint8(pos + 7))
    if (type === boxType) return true
    pos += size
  }
  return false
}

function resample(parts: DecodedPart[]): SourceAudioBlock {
  const first = parts[0]!
  const length = parts.reduce((sum, item) => sum + item.samples.length, 0)
  const start = Math.round(first.stamp * SOURCE_AUDIO_RATE)
  const end = Math.round((first.stamp + length / first.rate) * SOURCE_AUDIO_RATE)
  const outLength = Math.max(1, end - start)
  const input = new Float32Array(length)
  let offset = 0
  for (const part of parts) { input.set(part.samples, offset); offset += part.samples.length }
  if (first.rate === SOURCE_AUDIO_RATE && Math.abs(start / SOURCE_AUDIO_RATE - first.stamp) < 1e-6 && outLength === length) {
    return { start: start / SOURCE_AUDIO_RATE, samples: input }
  }
  const samples = new Float32Array(outLength)
  const cutoff = Math.min(0.9, 0.9 * SOURCE_AUDIO_RATE / first.rate)
  for (let k = 0; k < outLength; k++) {
    const pos = ((start + k) / SOURCE_AUDIO_RATE - first.stamp) * first.rate
    const left = Math.max(0, Math.floor(pos) - SINC_TAPS)
    const right = Math.min(length - 1, Math.floor(pos) + SINC_TAPS)
    let acc = 0, weightSum = 0
    for (let n = left; n <= right; n++) {
      const dt = pos - n
      const arg = Math.PI * cutoff * dt
      const sinc = Math.abs(arg) < 1e-6 ? 1 : Math.sin(arg) / arg
      const win = 0.5 + 0.5 * Math.cos(Math.PI * dt / (SINC_TAPS + 1))
      const w = cutoff * sinc * win
      acc += input[n]! * w
      weightSum += w
    }
    samples[k] = weightSum > 0 ? acc / weightSum : 0
  }
  return { start: start / SOURCE_AUDIO_RATE, samples }
}

/** Decode only the audio packets. The decoded PTS survives player seeks and rate changes. */
export async function decodeSourceAudio(track: Mp4AudioTrack, packets: AudioPacket[]): Promise<SourceAudioBlock[]> {
  const groups: DecodedPart[][] = []
  // Older MSE ignores the entire list when its first edit is empty. Check the
  // running engine only for tracks on which that would actually change the PTS.
  const ignoredEdit = track.leadingEmptyEdit && track.editOffset !== 0 && !(await mseAppliesEmptyEdit()) ? track.editOffset : 0
  let groupStart = -Infinity, groupSamples = 0, groupRate = 0, totalSeconds = 0, failure: Error | undefined
  const decoder = new AudioDecoder({
    output(frame) {
      try {
        if (failure) return
        const n = frame.numberOfFrames, rate = frame.sampleRate, channels = frame.numberOfChannels
        totalSeconds += n / rate
        if (n <= 0 || channels < 1 || channels > 16 || totalSeconds > 120) throw Error('Invalid audio frame')
        const stamp = frame.timestamp / 1e6
        const mono = new Float32Array(n)
        frame.copyTo(mono, { planeIndex: 0, format: 'f32-planar' })
        if (channels > 1) {
          const plane = new Float32Array(n)
          for (let c = 1; c < channels; c++) {
            frame.copyTo(plane, { planeIndex: c, format: 'f32-planar' })
            for (let i = 0; i < n; i++) mono[i] = mono[i]! + plane[i]!
          }
          for (let i = 0; i < n; i++) mono[i] = mono[i]! / channels
        }
        const expectedEnd = groupStart + groupSamples / groupRate
        if (!groups.length || groupRate !== rate || Math.abs(stamp - expectedEnd) > MAX_FRAME_JITTER_SECONDS) {
          groups.push([])
          groupStart = stamp
          groupSamples = 0
          groupRate = rate
        }
        groups.at(-1)!.push({ stamp, rate, samples: mono })
        groupSamples += n
      } catch (error) {
        failure = error instanceof Error ? error : Error('Invalid audio frame')
      } finally { frame.close() }
    },
    error(error) { failure = error },
  })
  try {
    decoder.configure(track.config)
    for (const packet of packets) {
      decoder.decode(new EncodedAudioChunk({ type: 'key', timestamp: Math.round((packet.start - ignoredEdit) * 1e6),
        duration: Math.round(packet.duration * 1e6), data: packet.data }))
    }
    await decoder.flush()
    if (failure) throw failure
    if (!groups.length || groups.length > 128) throw Error('Missing contiguous audio')
    const blocks: SourceAudioBlock[] = []
    for (const group of groups) blocks.push(resample(group))
    return blocks
  } finally {
    if (decoder.state !== 'closed') decoder.close()
  }
}

export class SourceAudioTap {
  private readonly listeners = new Set<SourceAudioListener>()
  private segments: Segment[] = []
  private track: Mp4AudioTrack | null = null
  private cc: number | null = null
  private version = 0
  private draining = false
  private consecutiveFailures = 0
  private readyState: SourceAudioStatus = 'pending'
  private mseOffsets = { audio: 0, audiovideo: 0 }

  constructor(private readonly statusChanged: () => void,
    private readonly decode = decodeSourceAudio) {}

  get status(): SourceAudioStatus { return this.readyState }

  private setStatus(value: SourceAudioStatus): void {
    if (this.readyState === value) return
    this.readyState = value
    this.statusChanged()
  }

  reset(status: SourceAudioStatus = 'pending'): void {
    this.version++
    this.segments = []
    this.track = null
    this.cc = null
    this.consecutiveFailures = 0
    this.mseOffsets = { audio: 0, audiovideo: 0 }
    this.setStatus(status)
    for (const listener of this.listeners) listener(null)
  }

  selectContinuity(cc: number): void {
    const previous = this.cc
    this.cc = cc
    if (previous !== null && previous !== cc) {
      this.version++
      if (this.track) this.setStatus('pending')
      for (const listener of this.listeners) listener(null)
      for (const item of this.segments) {
        if (item.cc === cc) for (const block of item.decoded ?? []) this.publish(block)
      }
    }
    void this.drain()
  }

  subscribe(listener: SourceAudioListener): () => void {
    this.listeners.add(listener)
    for (const item of this.segments) {
      if (item.cc === this.cc) for (const block of item.decoded ?? []) listener(block)
    }
    void this.drain()
    return () => { this.listeners.delete(listener) }
  }

  private prune(): void {
    const byteLimit = this.listeners.size ? MAX_ACTIVE_RAW_BYTES : MAX_IDLE_RAW_BYTES
    let size = this.segments.reduce((n, s) => n + s.size, 0)
    let seconds = this.segments.reduce((n, s) => n + s.duration, 0)
    while (this.segments.length > 0 && (size > byteLimit || seconds > MAX_SEGMENT_SECONDS || this.segments.length > MAX_SEGMENTS)) {
      if (this.segments.length === 1 && size <= byteLimit && seconds <= MAX_SEGMENT_SECONDS) break
      const removed = this.segments.shift()!
      size -= removed.size
      seconds -= removed.duration
    }
  }

  append({ type, frag, data, offset }: Pick<BufferAppendingData, 'type' | 'frag' | 'data' | 'offset'>): void {
    if (type === 'video') return
    try {
      const init = readMp4AudioTrack(data)
      if (init) {
        this.track = init
        this.consecutiveFailures = 0
        if (this.status === 'unavailable') this.setStatus('pending')
        return
      }
      if (!this.track) return
      if (offset !== undefined && Number.isFinite(offset)) this.mseOffsets[type] = offset
      const packets = readMp4AudioPackets(data, this.track, this.mseOffsets[type])
      if (!packets.length) return
      const start = packets[0]!.start, cc = frag.cc
      if (this.cc === null) this.cc = cc
      const item: Segment = { cc, start, track: this.track, packets,
        size: packets.reduce((n, packet) => n + packet.data.length, 0),
        duration: packets.reduce((n, packet) => n + packet.duration, 0) }
      const byteLimit = this.listeners.size ? MAX_ACTIVE_RAW_BYTES : MAX_IDLE_RAW_BYTES
      if (item.size > byteLimit || item.duration > MAX_SEGMENT_SECONDS) return
      // MSE may replace a segment or supersede LL-HLS partial segments after a rewind or quality switch.
      // Only prune covered sub-parts when every packet boundary in the new segment is contiguous.
      const lastPacket = packets[packets.length - 1]!
      const spanEnd = lastPacket.start + lastPacket.duration
      let contiguous = true
      let prevPacketEnd = start
      for (const packet of packets) {
        if (Math.abs(packet.start - prevPacketEnd) > MAX_FRAME_JITTER_SECONDS) {
          contiguous = false
          break
        }
        prevPacketEnd = packet.start + packet.duration
      }
      const eps = 1 / SOURCE_AUDIO_RATE
      this.segments = this.segments.filter(s =>
        s.cc !== cc || (Math.abs(s.start - start) > eps
          && !(contiguous && s.start >= start - eps && s.start + s.duration <= spanEnd + eps)))
      this.segments.push(item)
      this.prune()
      void this.drain()
    } catch {
      // Unsupported or malformed analysis media must never interrupt MSE playback.
      if (hasBox(data, 'moov') || ++this.consecutiveFailures >= 3) {
        if (this.readyState !== 'unavailable') this.reset('unavailable')
      }
    }
  }

  private publish(block: SourceAudioBlock): void {
    this.consecutiveFailures = 0
    this.setStatus('ready')
    for (const listener of this.listeners) listener(block)
  }

  private async drain(): Promise<void> {
    if (this.draining || !this.listeners.size) return
    this.draining = true
    try {
      while (this.listeners.size) {
        const item = this.segments.find(s => s.cc === this.cc && !s.decoded)
        if (!item) break
        const version = this.version
        try { item.decoded = await this.decode(item.track, item.packets) }
        catch (error) {
          if (version === this.version && this.segments.includes(item)) {
            item.decoded = []
            item.packets = []
            item.size = 0
            const unsupported = error instanceof Error && error.name === 'NotSupportedError'
            if (unsupported || ++this.consecutiveFailures >= 3) this.reset('unavailable')
          }
          continue
        }
        if (version === this.version && this.segments.includes(item)) {
          item.packets = []
          item.size = 0
          this.prune()
          for (const block of item.decoded) this.publish(block)
        }
      }
    } finally { this.draining = false }
  }
}
