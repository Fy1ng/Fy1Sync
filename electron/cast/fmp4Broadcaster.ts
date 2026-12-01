/**
 * Parses a continuous fragmented MP4 byte stream from FFmpeg (`pipe:1`) into complete
 * ISO BMFF top-level boxes (`ftyp`, `moov`, `moof` + `mdat`), extracts the exact RFC 6381
 * MSE MIME type string from `moov` (`avcC`, `hvcC`, `vpcC`, `av1C`, `mp4a`), caches the
 * initialization segment + complete latest GOP starting strictly on a video IDR keyframe
 * (bounded by a hard byte cap so long GOPs never lose their leading IDR), and broadcasts
 * each fragment immediately to connected `/live.mp4` subscribers.
 */

export interface Fmp4Subscriber {
  write: (chunk: Buffer) => void
  end: () => void
}

export interface Fmp4BroadcasterOptions {
  /** Max buffered partial-box bytes before triggering framing resync/desync (default 16 MiB). */
  maxPendingBytes?: number
  /** Hard memory cap for caching the active GOP from its leading IDR keyframe (default 32 MiB). */
  maxGopBytes?: number
  /** Invoked when framing overflow or corrupt box headers require resync / muxer rebuild. */
  onDesync?: (reason: string) => void
}

interface ParsedBox {
  type: string
  data: Buffer
}

const DEFAULT_MAX_PENDING_BYTES = 16 * 1024 * 1024
const DEFAULT_MAX_GOP_BYTES = 32 * 1024 * 1024
const TOP_LEVEL_BOX_TYPES = new Set(['ftyp', 'moov', 'moof', 'mdat', 'styp', 'sidx', 'free', 'skip', 'mfra', 'prft'])
const RESYNC_START_TYPES = new Set(['ftyp', 'moov', 'moof', 'styp'])
const VISUAL_SAMPLE_ENTRY_HEADER_BYTES = 78

function readFourCC(buf: Buffer, offset: number): string {
  return buf.toString('ascii', offset, offset + 4)
}

function isPrintableFourCC(buf: Buffer, offset: number): boolean {
  if (offset + 4 > buf.length) return false
  for (let i = 0; i < 4; i++) {
    const b = buf[offset + i]!
    if (b < 0x20 || b > 0x7e) return false
  }
  return true
}

function reverseBits32(value: number): number {
  let v = value >>> 0
  let out = 0
  for (let i = 0; i < 32; i++) {
    out = ((out << 1) | (v & 1)) >>> 0
    v >>>= 1
  }
  return out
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

/**
 * Parse ISO/IEC 14496-15 `avcC` payload into RFC 6381 codec string (e.g. `avc1.64002a`).
 */
export function parseAvccCodecString(payload: Buffer, sampleEntry: 'avc1' | 'avc3' = 'avc1'): string | null {
  if (payload.length < 4) return null
  const profile = payload[1]!.toString(16).padStart(2, '0')
  const compat = payload[2]!.toString(16).padStart(2, '0')
  const level = payload[3]!.toString(16).padStart(2, '0')
  return `${sampleEntry}.${profile}${compat}${level}`
}

/**
 * Parse ISO/IEC 14496-15 §8.3.3.1 / §E.3 `hvcC` (`HEVCDecoderConfigurationRecord`) payload
 * into an RFC 6381 codec string (e.g. `hvc1.1.6.L120.90`, `hvc1.2.4.L150.B0`).
 */
export function parseHvccCodecString(payload: Buffer, sampleEntry: 'hvc1' | 'hev1' = 'hvc1'): string | null {
  if (payload.length < 13) return null
  const byte1 = payload[1]!
  const profileSpaceIdx = (byte1 >> 6) & 0x03
  const profileSpace = ['', 'A', 'B', 'C'][profileSpaceIdx] ?? ''
  const tierFlag = (byte1 & 0x20) !== 0 ? 'H' : 'L'
  const profileIdc = byte1 & 0x1f
  const compatFlags = payload.readUInt32BE(2)
  const compatHex = reverseBits32(compatFlags).toString(16).toUpperCase()
  const levelIdc = payload[12]!

  const constraintBytes: number[] = []
  for (let i = 0; i < 6; i++) constraintBytes.push(payload[6 + i]!)
  while (constraintBytes.length > 0 && constraintBytes.at(-1) === 0) {
    constraintBytes.pop()
  }
  const constraintSuffix = constraintBytes.length > 0
    ? `.${constraintBytes.map(b => b.toString(16).toUpperCase()).join('.')}`
    : '.00'
  return `${sampleEntry}.${profileSpace}${profileIdc}.${compatHex}.${tierFlag}${levelIdc}${constraintSuffix}`
}

/**
 * Parse VP9 `vpcC` FullBox payload into RFC 6381 codec string (e.g. `vp09.00.41.08`).
 */
export function parseVpccCodecString(payload: Buffer): string | null {
  if (payload.length < 7) return null
  const profile = String(payload[4]!).padStart(2, '0')
  const level = String(payload[5]!).padStart(2, '0')
  const bitDepth = String((payload[6]! >> 4) & 0x0f).padStart(2, '0')
  return `vp09.${profile}.${level}.${bitDepth}`
}

/**
 * Parse AV1 `av1C` payload into RFC 6381 codec string (e.g. `av01.0.08M.08`).
 */
export function parseAv1cCodecString(payload: Buffer): string | null {
  if (payload.length < 4) return null
  const profile = (payload[1]! >> 5) & 0x07
  const level = String(payload[1]! & 0x1f).padStart(2, '0')
  const tier = (payload[2]! & 0x80) !== 0 ? 'H' : 'M'
  const highBitDepth = (payload[2]! & 0x40) !== 0
  const twelveBit = (payload[2]! & 0x20) !== 0
  const bitDepth = highBitDepth ? (twelveBit ? '12' : '10') : '08'
  return `av01.${profile}.${level}${tier}.${bitDepth}`
}

function extractVideoCodecFromStsd(buf: Buffer, stsdStart: number, stsdEnd: number): string | null {
  const entriesStart = stsdStart + 8 // version(1) + flags(3) + entry_count(4)
  if (entriesStart >= stsdEnd) return null
  for (const entry of walkChildBoxes(buf, entriesStart, stsdEnd)) {
    const childStart = entry.start + entry.headerSize + VISUAL_SAMPLE_ENTRY_HEADER_BYTES
    if (childStart >= entry.end) continue
    const children = walkChildBoxes(buf, childStart, entry.end)
    if (entry.type === 'avc1' || entry.type === 'avc3') {
      const avcC = children.find(c => c.type === 'avcC')
      if (avcC) {
        const parsed = parseAvccCodecString(buf.subarray(avcC.start + avcC.headerSize, avcC.end), entry.type)
        if (parsed) return parsed
      }
      return `${entry.type}.64002a`
    }
    if (entry.type === 'hvc1' || entry.type === 'hev1') {
      const hvcC = children.find(c => c.type === 'hvcC')
      if (hvcC) {
        const parsed = parseHvccCodecString(buf.subarray(hvcC.start + hvcC.headerSize, hvcC.end), entry.type)
        if (parsed) return parsed
      }
      return `${entry.type}.1.6.L120.90`
    }
    if (entry.type === 'vp09') {
      const vpcC = children.find(c => c.type === 'vpcC')
      if (vpcC) {
        const parsed = parseVpccCodecString(buf.subarray(vpcC.start + vpcC.headerSize, vpcC.end))
        if (parsed) return parsed
      }
      return 'vp09.00.41.08'
    }
    if (entry.type === 'av01') {
      const av1C = children.find(c => c.type === 'av1C')
      if (av1C) {
        const parsed = parseAv1cCodecString(buf.subarray(av1C.start + av1C.headerSize, av1C.end))
        if (parsed) return parsed
      }
      return 'av01.0.08M.08'
    }
  }
  return null
}

function extractAudioCodecFromStsd(buf: Buffer, stsdStart: number, stsdEnd: number): string | null {
  const entriesStart = stsdStart + 8
  if (entriesStart >= stsdEnd) return null
  for (const entry of walkChildBoxes(buf, entriesStart, stsdEnd)) {
    if (entry.type === 'mp4a') return 'mp4a.40.2'
  }
  return null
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
    let stsdBox: { start: number; end: number; headerSize: number } | null = null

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
          } else if (mdiaChild.type === 'minf') {
            for (const minfChild of walkChildBoxes(moov, mdiaChild.start + mdiaChild.headerSize, mdiaChild.end)) {
              if (minfChild.type !== 'stbl') continue
              for (const stblChild of walkChildBoxes(moov, minfChild.start + minfChild.headerSize, minfChild.end)) {
                if (stblChild.type === 'stsd') stsdBox = stblChild
              }
            }
          }
        }
      }
    }

    const trakSlice = moov.subarray(box.start, box.end)
    if (isVideo) {
      if (trackId > 0) videoTrackId = trackId
      if (timescale > 0) videoTimescale = timescale
      if (stsdBox) {
        videoCodecStr = extractVideoCodecFromStsd(moov, stsdBox.start + stsdBox.headerSize, stsdBox.end)
      }
      if (!videoCodecStr) {
        // Fallback scan for synthetic/minimal moov boxes without full stsd nesting.
        const avcIdx = trakSlice.indexOf(Buffer.from('avcC'))
        const hvcIdx = trakSlice.indexOf(Buffer.from('hvcC'))
        const vpcIdx = trakSlice.indexOf(Buffer.from('vpcC'))
        const av1Idx = trakSlice.indexOf(Buffer.from('av1C'))
        if (avcIdx >= 0 && avcIdx + 8 <= trakSlice.length) {
          videoCodecStr = parseAvccCodecString(trakSlice.subarray(avcIdx + 4))
        } else if (hvcIdx >= 0 && hvcIdx + 17 <= trakSlice.length) {
          const sampleEntry = trakSlice.includes(Buffer.from('hev1')) && !trakSlice.includes(Buffer.from('hvc1')) ? 'hev1' : 'hvc1'
          videoCodecStr = parseHvccCodecString(trakSlice.subarray(hvcIdx + 4), sampleEntry)
        } else if (vpcIdx >= 0 && vpcIdx + 11 <= trakSlice.length) {
          videoCodecStr = parseVpccCodecString(trakSlice.subarray(vpcIdx + 4))
        } else if (av1Idx >= 0 && av1Idx + 8 <= trakSlice.length) {
          videoCodecStr = parseAv1cCodecString(trakSlice.subarray(av1Idx + 4))
        }
      }
    } else if (isAudio) {
      if (stsdBox) {
        audioCodecStr = extractAudioCodecFromStsd(moov, stsdBox.start + stsdBox.headerSize, stsdBox.end)
      }
      if (!audioCodecStr && trakSlice.includes(Buffer.from('mp4a'))) {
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
  private readonly maxPendingBytes: number
  private readonly maxGopBytes: number
  private readonly onDesync?: (reason: string) => void
  private pending: Buffer = Buffer.alloc(0)
  private resyncing = false
  private ftypBox: Buffer | null = null
  private initSegment: Buffer | null = null
  private pendingMoof: { data: Buffer; hasVideo: boolean; isKeyframe: boolean; decodeTimeSeconds: number | null } | null = null
  private latestGop: Buffer[] = []
  private latestGopBytes = 0
  private hasKeyframeInGop = false
  private videoTrackId = 1
  private videoTimescale = 90_000
  private mimeTypeValue = 'video/mp4; codecs="avc1.64002a, mp4a.40.2"'
  private firstVideoSecondsValue: number | null = null
  private latestVideoSecondsValue: number | null = null
  private readonly subscribers = new Set<Fmp4Subscriber>()
  private readonly readyWaiters = new Set<() => void>()
  private closed = false

  constructor(options: Fmp4BroadcasterOptions = {}) {
    this.maxPendingBytes = options.maxPendingBytes ?? DEFAULT_MAX_PENDING_BYTES
    this.maxGopBytes = options.maxGopBytes ?? DEFAULT_MAX_GOP_BYTES
    this.onDesync = options.onDesync
  }

  get mimeType(): string {
    return this.mimeTypeValue
  }

  get ready(): boolean {
    return this.initSegment !== null && this.hasKeyframeInGop && this.latestGop.length > 0
  }

  get firstVideoSeconds(): number | null {
    return this.firstVideoSecondsValue
  }

  get latestVideoSeconds(): number | null {
    return this.latestVideoSecondsValue
  }

  get cachedGopFragmentCount(): number {
    return this.latestGop.length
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

    if (this.resyncing) {
      const boundary = this.findCleanBoxBoundary(this.pending, 0)
      if (boundary < 0) {
        // Retain only the last 7 bytes in case a box header straddles chunk boundaries.
        this.pending = this.pending.length > 7 ? Buffer.from(this.pending.subarray(this.pending.length - 7)) : this.pending
        return
      }
      this.pending = Buffer.from(this.pending.subarray(boundary))
      this.resyncing = false
    }

    if (this.pending.length > this.maxPendingBytes) {
      this.handleFramingDesync(`pending buffer exceeded ${this.maxPendingBytes} bytes`)
      if (this.resyncing) return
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
        if (this.hasKeyframeInGop) {
          for (const fragment of this.latestGop) subscriber.write(fragment)
        }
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
    this.pendingMoof = null
    this.wakeReadyWaiters()
    for (const sub of this.subscribers) {
      try { sub.end() } catch {}
    }
    this.subscribers.clear()
  }

  /**
   * Scan `buf` starting at `fromOffset` for a plausible clean top-level ISO BMFF box boundary
   * (`ftyp`, `moov`, `moof`, `styp`) whose size is valid and aligns cleanly with the next box.
   */
  private findCleanBoxBoundary(buf: Buffer, fromOffset: number): number {
    for (let offset = fromOffset; offset + 8 <= buf.length; offset++) {
      if (!isPrintableFourCC(buf, offset + 4)) continue
      const type = readFourCC(buf, offset + 4)
      if (!RESYNC_START_TYPES.has(type)) continue
      let size = buf.readUInt32BE(offset)
      let headerSize = 8
      if (size === 1) {
        if (offset + 16 > buf.length) return offset
        size = Number(buf.readBigUInt64BE(offset + 8))
        headerSize = 16
      }
      if (size < headerSize || size > this.maxPendingBytes) continue
      // Verify alignment with the following top-level box when enough bytes are already buffered.
      const nextOffset = offset + size
      if (nextOffset + 8 <= buf.length) {
        if (!isPrintableFourCC(buf, nextOffset + 4)) continue
        const nextType = readFourCC(buf, nextOffset + 4)
        if (!TOP_LEVEL_BOX_TYPES.has(nextType)) continue
        if (type === 'moof' && nextType !== 'mdat') continue
      }
      return offset
    }
    return -1
  }

  private handleFramingDesync(reason: string): void {
    this.pendingMoof = null
    this.latestGop = []
    this.latestGopBytes = 0
    this.hasKeyframeInGop = false
    const boundary = this.findCleanBoxBoundary(this.pending, 1)
    if (boundary > 0) {
      this.pending = Buffer.from(this.pending.subarray(boundary))
      this.resyncing = false
    } else {
      this.pending = this.pending.length > 7 ? Buffer.from(this.pending.subarray(this.pending.length - 7)) : Buffer.alloc(0)
      this.resyncing = true
    }
    try {
      this.onDesync?.(reason)
    } catch {
      /* Isolate desync callback errors. */
    }
  }

  private tryReadNextBox(): ParsedBox | null {
    if (this.pending.length < 8) return null
    if (!isPrintableFourCC(this.pending, 4)) {
      this.handleFramingDesync('non-printable top-level box fourcc')
      return null
    }
    let size = this.pending.readUInt32BE(0)
    const type = readFourCC(this.pending, 4)
    let headerSize = 8
    if (size === 1) {
      if (this.pending.length < 16) return null
      size = Number(this.pending.readBigUInt64BE(8))
      headerSize = 16
    }
    if (size < headerSize || size > this.maxPendingBytes || !TOP_LEVEL_BOX_TYPES.has(type)) {
      this.handleFramingDesync(`invalid box header type=${type} size=${size}`)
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
        hasVideo: info.hasVideo,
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

      if (isKeyframe) {
        if (fragment.byteLength <= this.maxGopBytes) {
          this.latestGop = [fragment]
          this.latestGopBytes = fragment.byteLength
          this.hasKeyframeInGop = true
        } else {
          this.latestGop = []
          this.latestGopBytes = 0
          this.hasKeyframeInGop = false
        }
      } else if (this.hasKeyframeInGop) {
        // Keep every fragment since the most recent video IDR keyframe intact up to `maxGopBytes`.
        // Never slice off the leading IDR; if a pathological GOP exceeds the byte cap, invalidate
        // the cache so new joiners wait for the next clean IDR instead of decoding P-frames blind.
        if (this.latestGopBytes + fragment.byteLength <= this.maxGopBytes) {
          this.latestGop.push(fragment)
          this.latestGopBytes += fragment.byteLength
        } else {
          this.latestGop = []
          this.latestGopBytes = 0
          this.hasKeyframeInGop = false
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
