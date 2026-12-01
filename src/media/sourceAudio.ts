import type { BufferAppendingData } from 'hls.js'
import { readMp4AudioPackets, readMp4AudioTrack, type AudioPacket, type Mp4AudioTrack } from './mp4Audio'
import { mseAppliesEmptyEdit } from './mseEmptyEdit'

export const SOURCE_AUDIO_RATE = 16000
export interface SourceAudioBlock { start: number; samples: Float32Array }
export type SourceAudioStatus = 'pending' | 'ready' | 'unavailable'
export type SourceAudioListener = (block: SourceAudioBlock | null) => void
interface Segment {
  cc: number
  track: Mp4AudioTrack
  packets: AudioPacket[]
  size: number
  duration: number
  decoded?: SourceAudioBlock[]
}

interface DecodedPart { stamp: number; rate: number; samples: Float32Array }

async function resample(parts: DecodedPart[]): Promise<SourceAudioBlock> {
  const first = parts[0]!
  const length = parts.reduce((sum, item) => sum + item.samples.length, 0)
  const start = Math.round(first.stamp * SOURCE_AUDIO_RATE)
  const end = Math.round((first.stamp + length / first.rate) * SOURCE_AUDIO_RATE)
  const context = new OfflineAudioContext(1, Math.max(1, end - start), SOURCE_AUDIO_RATE)
  const buffer = context.createBuffer(1, length, first.rate)
  const input = buffer.getChannelData(0)
  let offset = 0
  for (const part of parts) { input.set(part.samples, offset); offset += part.samples.length }
  const source = context.createBufferSource()
  source.buffer = buffer
  source.connect(context.destination)
  source.start()
  const output = await context.startRendering()
  return { start: start / SOURCE_AUDIO_RATE, samples: output.getChannelData(0) }
}

/** Decode only the audio packets. The decoded PTS survives player seeks and rate changes. */
export async function decodeSourceAudio(track: Mp4AudioTrack, packets: AudioPacket[]): Promise<SourceAudioBlock[]> {
  const groups: DecodedPart[][] = []
  // Older MSE ignores the entire list when its first edit is empty. Check the
  // running engine only for tracks on which that would actually change the PTS.
  const ignoredEdit = track.leadingEmptyEdit && track.editOffset !== 0 && !(await mseAppliesEmptyEdit()) ? track.editOffset : 0
  let previousEnd = -Infinity, totalSeconds = 0, failure: Error | undefined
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
        if (Math.abs(stamp - previousEnd) > 1.5 / rate || groups.at(-1)?.[0]?.rate !== rate) groups.push([])
        groups.at(-1)!.push({ stamp, rate, samples: mono })
        previousEnd = stamp + n / rate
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
    for (const group of groups) blocks.push(await resample(group))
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

  append({ type, frag, data, offset }: Pick<BufferAppendingData, 'type' | 'frag' | 'data' | 'offset'>): void {
    if (type === 'video') return
    try {
      const init = readMp4AudioTrack(data)
      if (init) {
        this.track = init
        if (this.status === 'unavailable') this.setStatus('pending')
        return
      }
      if (!this.track) return
      if (offset !== undefined && Number.isFinite(offset)) this.mseOffsets[type] = offset
      const packets = readMp4AudioPackets(data, this.track, this.mseOffsets[type])
      if (!packets.length) return
      const start = packets[0]!.start, cc = frag.cc
      if (this.cc === null) this.cc = cc
      const item = { cc, track: this.track, packets, size: packets.reduce((n, packet) => n + packet.data.length, 0),
        duration: packets.reduce((n, packet) => n + packet.duration, 0) }
      // MSE may replace a segment after a rewind or quality switch.
      this.segments = this.segments.filter(s => s.cc !== cc || Math.abs(s.packets[0]!.start - start) > 1 / SOURCE_AUDIO_RATE)
      this.segments.push(item)
      let size = this.segments.reduce((n, s) => n + s.size, 0)
      let seconds = this.segments.reduce((n, s) => n + s.duration, 0)
      while (this.segments.length > 1 && (size > 8 * 1024 * 1024 || seconds > 210 || this.segments.length > 256)) {
        const removed = this.segments.shift()!
        size -= removed.size
        seconds -= removed.duration
      }
      void this.drain()
    } catch {
      // Unsupported or malformed analysis media must never interrupt MSE playback.
      if (this.readyState !== 'unavailable') this.reset('unavailable')
    }
  }

  private publish(block: SourceAudioBlock): void {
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
        catch {
          if (version === this.version && this.segments.includes(item)) this.reset('unavailable')
          continue
        }
        if (version === this.version && this.segments.includes(item)) {
          for (const block of item.decoded) this.publish(block)
        }
      }
    } finally { this.draining = false }
  }
}
