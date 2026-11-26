/**
 * Parses a continuous fragmented MP4 byte stream from FFmpeg (`pipe:1`) into complete
 * ISO BMFF top-level boxes (`ftyp`, `moov`, `moof` + `mdat`), extracts the exact RFC 6381
 * MSE MIME type string from `moov`, caches the initialization segment + latest GOP starting
 * on a video keyframe so mid-stream HTTP clients start cleanly in < 0.5s, and broadcasts
 * each 0.5s fragment immediately to connected `/live.mp4` subscribers.
 */

export interface Fmp4Subscriber {
  write: (chunk: Buffer) => void
  end: () => void
}

interface ParsedBox {
  type: string
  data: Buffer
}

const MAX_PENDING_BYTES = 16 * 1024 * 1024
const MAX_GOP_FRAGMENTS = 24

function readFourCC(buf: Buffer, offset: number): string {
  return buf.toString('ascii', offset, offset + 4)
}

function walkChildBoxes(buf: Buffer, start: number, end: number): Array<{ type: string; start: number; end: number; headerSize: number }> {
  const result: Array<{ type: string; start: number; end: number; headerSize: number }> = []
  let offset = start
  while (offset + 8 <= end) {
    let size = buf.readUInt32BE(offset)
    const type = readFourCC(buf, offset + 4)
    let headerSize = 8
    if (size === 1) {
      if (offset + 16 > end) break
      size = Number(buf.readBigUInt64BE(offset + 8))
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

export function extractMoovInfo(moov: Buffer): {
  mimeType: string
  videoTrackId: number
  videoTimescale: number
} {
  let videoTrackId = 1
  let videoTimescale = 90_000
  let videoCodecStr: string | null = null
  let audioCodecStr: string | null = null

  for (const box of walkChildBoxes(moov, 8, moov.length)) {
    if (box.type !== 'trak') continue
    let trackId = 0
    let isVideo = false
    let isAudio = false
    let timescale = 90_000

    for (const child of walkChildBoxes(moov, box.start + box.headerSize, box.end)) {
      if (child.type === 'tkhd' && child.end - child.start >= 24) {
        const version = moov[child.start + child.headerSize]!
        trackId = version === 1
          ? moov.readUInt32BE(child.start + child.headerSize + 20)
          : moov.readUInt32BE(child.start + child.headerSize + 12)
      } else if (child.type === 'mdia') {
        for (const mdiaChild of walkChildBoxes(moov, child.start + child.headerSize, child.end)) {
          if (mdiaChild.type === 'mdhd' && mdiaChild.end - mdiaChild.start >= 24) {
            const version = moov[mdiaChild.start + mdiaChild.headerSize]!
            timescale = version === 1
              ? moov.readUInt32BE(mdiaChild.start + mdiaChild.headerSize + 20)
              : moov.readUInt32BE(mdiaChild.start + mdiaChild.headerSize + 12)
          } else if (mdiaChild.type === 'hdlr' && mdiaChild.end - mdiaChild.start >= 20) {
            const handler = readFourCC(moov, mdiaChild.start + mdiaChild.headerSize + 8)
            if (handler === 'vide') isVideo = true
            else if (handler === 'soun') isAudio = true
          }
        }
      }
    }

    const trakSlice = moov.subarray(box.start, box.end)
    if (isVideo) {
      if (trackId > 0) videoTrackId = trackId
      if (timescale > 0) videoTimescale = timescale
      const avcIdx = trakSlice.indexOf(Buffer.from('avcC'))
      if (avcIdx >= 0 && avcIdx + 8 <= trakSlice.length) {
        const profile = trakSlice[avcIdx + 5]!.toString(16).padStart(2, '0')
        const compat = trakSlice[avcIdx + 6]!.toString(16).padStart(2, '0')
        const level = trakSlice[avcIdx + 7]!.toString(16).padStart(2, '0')
        videoCodecStr = `avc1.${profile}${compat}${level}`
      } else if (trakSlice.includes(Buffer.from('hvcC'))) {
        videoCodecStr = 'hvc1.1.6.L120.90'
      } else if (trakSlice.includes(Buffer.from('vpcC'))) {
        videoCodecStr = 'vp09.00.41.08'
      } else if (trakSlice.includes(Buffer.from('av1C'))) {
        videoCodecStr = 'av01.0.08M.08'
      }
    } else if (isAudio) {
      if (trakSlice.includes(Buffer.from('mp4a'))) {
        audioCodecStr = 'mp4a.40.2'
      }
    }
  }

  const codecs = [videoCodecStr ?? 'avc1.64002a', audioCodecStr ?? 'mp4a.40.2'].join(', ')
  return {
    mimeType: `video/mp4; codecs="${codecs}"`,
    videoTrackId,
    videoTimescale,
  }
}

export function inspectMoofVideoTrack(
  moof: Buffer,
  videoTrackId: number,
  videoTimescale: number,
): { hasVideo: boolean; isKeyframe: boolean; decodeTimeSeconds: number | null } {
  for (const box of walkChildBoxes(moof, 8, moof.length)) {
    if (box.type !== 'traf') continue
    let trackId = 0
    let defaultSampleFlags: number | null = null
    let firstSampleFlags: number | null = null
    let decodeTimeSeconds: number | null = null

    for (const child of walkChildBoxes(moof, box.start + box.headerSize, box.end)) {
      const payload = child.start + child.headerSize
      if (child.type === 'tfhd' && child.end - payload >= 8) {
        const flags = (moof[payload + 1]! << 16) | (moof[payload + 2]! << 8) | moof[payload + 3]!
        trackId = moof.readUInt32BE(payload + 4)
        let cursor = payload + 8
        if (flags & 0x000001) cursor += 8 // base_data_offset
        if (flags & 0x000002) cursor += 4 // sample_description_index
        if (flags & 0x000008) cursor += 4 // default_sample_duration
        if (flags & 0x000010) cursor += 4 // default_sample_size
        if ((flags & 0x000020) && cursor + 4 <= child.end) {
          defaultSampleFlags = moof.readUInt32BE(cursor)
        }
      } else if (child.type === 'tfdt' && child.end - payload >= 8) {
        const version = moof[payload]!
        if (version === 1 && child.end - payload >= 12) {
          decodeTimeSeconds = Number(moof.readBigUInt64BE(payload + 4)) / videoTimescale
        } else {
          decodeTimeSeconds = moof.readUInt32BE(payload + 4) / videoTimescale
        }
      } else if (child.type === 'trun' && child.end - payload >= 8) {
        const flags = (moof[payload + 1]! << 16) | (moof[payload + 2]! << 8) | moof[payload + 3]!
        const sampleCount = moof.readUInt32BE(payload + 4)
        let cursor = payload + 8
        if (flags & 0x000001) cursor += 4 // data_offset
        if ((flags & 0x000004) && cursor + 4 <= child.end) {
          firstSampleFlags = moof.readUInt32BE(cursor)
        } else if (sampleCount > 0 && (flags & 0x000400)) {
          if (flags & 0x000100) cursor += 4 // sample_duration
          if (flags & 0x000200) cursor += 4 // sample_size
          if (cursor + 4 <= child.end) firstSampleFlags = moof.readUInt32BE(cursor)
        }
      }
    }

    if (trackId === videoTrackId) {
      const effectiveFlags = firstSampleFlags ?? defaultSampleFlags
      // ISO 14496-12: bit 16 (0x00010000) is sample_is_non_sync_sample (0 = keyframe/sync).
      const isKeyframe = effectiveFlags === null ? true : (effectiveFlags & 0x00010000) === 0
      return { hasVideo: true, isKeyframe, decodeTimeSeconds }
    }
  }
  return { hasVideo: false, isKeyframe: false, decodeTimeSeconds: null }
}

export class Fmp4Broadcaster {
  private pending: Buffer = Buffer.alloc(0)
  private ftypBox: Buffer | null = null
  private initSegment: Buffer | null = null
  private pendingMoof: { data: Buffer; isKeyframe: boolean; decodeTimeSeconds: number | null } | null = null
  private latestGop: Buffer[] = []
  private videoTrackId = 1
  private videoTimescale = 90_000
  private mimeTypeValue = 'video/mp4; codecs="avc1.64002a, mp4a.40.2"'
  private firstVideoSecondsValue: number | null = null
  private latestVideoSecondsValue: number | null = null
  private readonly subscribers = new Set<Fmp4Subscriber>()
  private readonly readyWaiters = new Set<() => void>()
  private closed = false

  get mimeType(): string {
    return this.mimeTypeValue
  }

  get ready(): boolean {
    return this.initSegment !== null && this.latestGop.length > 0
  }

  get firstVideoSeconds(): number | null {
    return this.firstVideoSecondsValue
  }

  get latestVideoSeconds(): number | null {
    return this.latestVideoSecondsValue
  }

  waitUntilReady(signal?: AbortSignal, timeoutMs = 10_000): Promise<boolean> {
    if (this.ready) return Promise.resolve(true)
    if (this.closed || signal?.aborted) return Promise.resolve(false)
    return new Promise<boolean>(resolve => {
      let settled = false
      const done = (ok: boolean) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        this.readyWaiters.delete(onReady)
        resolve(ok)
      }
      const onReady = () => done(this.ready)
      const onAbort = () => done(false)
      const timer = setTimeout(() => done(this.ready), timeoutMs)
      this.readyWaiters.add(onReady)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  /** Feed raw bytes arriving from FFmpeg stdout (`pipe:1`). */
  push(chunk: Buffer): void {
    if (this.closed || chunk.length === 0) return
    this.pending = this.pending.length === 0 ? chunk : Buffer.concat([this.pending, chunk])
    if (this.pending.length > MAX_PENDING_BYTES) {
      this.pending = Buffer.alloc(0)
      return
    }
    while (this.pending.length >= 8) {
      const box = this.tryReadNextBox()
      if (!box) break
      this.handleBox(box)
    }
  }

  subscribe(subscriber: Fmp4Subscriber): () => void {
    if (this.closed) {
      subscriber.end()
      return () => {}
    }
    this.subscribers.add(subscriber)
    if (this.initSegment) {
      try {
        subscriber.write(this.initSegment)
        for (const fragment of this.latestGop) subscriber.write(fragment)
      } catch {
        this.subscribers.delete(subscriber)
        return () => {}
      }
    }
    return () => {
      this.subscribers.delete(subscriber)
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.pending = Buffer.alloc(0)
    this.wakeReadyWaiters()
    for (const sub of this.subscribers) {
      try { sub.end() } catch {}
    }
    this.subscribers.clear()
  }

  private tryReadNextBox(): ParsedBox | null {
    if (this.pending.length < 8) return null
    let size = this.pending.readUInt32BE(0)
    const type = readFourCC(this.pending, 4)
    if (size === 1) {
      if (this.pending.length < 16) return null
      size = Number(this.pending.readBigUInt64BE(8))
    }
    if (size < 8) {
      // Corrupt framing; drop buffer to avoid infinite loop.
      this.pending = Buffer.alloc(0)
      return null
    }
    if (this.pending.length < size) return null
    const data = Buffer.from(this.pending.subarray(0, size))
    this.pending = this.pending.subarray(size)
    return { type, data }
  }

  private handleBox(box: ParsedBox): void {
    if (box.type === 'ftyp') {
      this.ftypBox = box.data
      return
    }
    if (box.type === 'moov') {
      const info = extractMoovInfo(box.data)
      this.mimeTypeValue = info.mimeType
      this.videoTrackId = info.videoTrackId
      this.videoTimescale = info.videoTimescale
      this.initSegment = this.ftypBox ? Buffer.concat([this.ftypBox, box.data]) : box.data
      for (const sub of this.subscribers) {
        try { sub.write(this.initSegment) } catch {}
      }
      return
    }
    if (box.type === 'moof') {
      const info = inspectMoofVideoTrack(box.data, this.videoTrackId, this.videoTimescale)
      this.pendingMoof = {
        data: box.data,
        isKeyframe: info.hasVideo && info.isKeyframe,
        decodeTimeSeconds: info.decodeTimeSeconds,
      }
      return
    }
    if (box.type === 'mdat' && this.pendingMoof) {
      const fragment = Buffer.concat([this.pendingMoof.data, box.data])
      const isKeyframe = this.pendingMoof.isKeyframe
      if (this.pendingMoof.decodeTimeSeconds !== null) {
        if (this.firstVideoSecondsValue === null) {
          this.firstVideoSecondsValue = this.pendingMoof.decodeTimeSeconds
        }
        this.latestVideoSecondsValue = this.pendingMoof.decodeTimeSeconds
      }
      this.pendingMoof = null

      if (isKeyframe || this.latestGop.length === 0) {
        this.latestGop = [fragment]
      } else {
        this.latestGop.push(fragment)
        if (this.latestGop.length > MAX_GOP_FRAGMENTS) {
          this.latestGop = this.latestGop.slice(-MAX_GOP_FRAGMENTS)
        }
      }
      if (this.ready) this.wakeReadyWaiters()
      for (const sub of this.subscribers) {
        try { sub.write(fragment) } catch {}
      }
    }
  }

  private wakeReadyWaiters(): void {
    for (const wake of this.readyWaiters) wake()
    this.readyWaiters.clear()
  }
}
