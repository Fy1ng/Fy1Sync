/** Audio access units from the fragmented MP4 bytes hls.js appends to MSE. */
export interface Mp4AudioTrack {
  id: number
  timescale: number
  editOffset: number
  leadingEmptyEdit: boolean
  defaultDuration: number
  defaultSize: number
  config: AudioDecoderConfig
}

export interface AudioPacket { start: number; duration: number; data: Uint8Array<ArrayBuffer> }

interface Box { type: string; start: number; payload: number; end: number }
const ascii = (view: DataView, at: number) =>
  String.fromCharCode(view.getUint8(at), view.getUint8(at + 1), view.getUint8(at + 2), view.getUint8(at + 3))

function* boxes(view: DataView, start: number, end: number): Generator<Box> {
  while (start < end) {
    if (end - start < 8) throw Error('Incomplete MP4 box')
    let size = view.getUint32(start), header = 8
    if (size === 1) { size = Number(view.getBigUint64(start + 8)); header = 16 }
    if (size === 0) size = end - start
    if (size < header || size > end - start) throw Error('Invalid MP4 size')
    yield { type: ascii(view, start + 4), start, payload: start + header, end: start + size }
    start += size
  }
}

function child(view: DataView, box: Box, type: string, skip = 0): Box {
  for (const item of boxes(view, box.payload + skip, box.end)) if (item.type === type) return item
  throw Error('Missing MP4 ' + type)
}

function descriptor(view: DataView, at: number, expected: number, end: number): { data: number; end: number } {
  if (at >= end || view.getUint8(at++) !== expected) throw Error('Unsupported ES descriptor')
  let size = 0
  for (let i = 0; i < 4 && at < end; i++) {
    const octet = view.getUint8(at++)
    size = size * 128 + (octet & 127)
    if (!(octet & 128) && at + size <= end) return { data: at, end: at + size }
    if (!(octet & 128)) break
  }
  throw Error('Invalid ES descriptor size')
}

function audioConfig(bytes: Uint8Array, view: DataView, entry: Box): AudioDecoderConfig {
  const numberOfChannels = view.getUint16(entry.payload + 16)
  const sampleRate = view.getUint32(entry.payload + 24) / 65536
  if (entry.type === 'Opus' && numberOfChannels <= 2) {
    return { codec: 'opus', sampleRate: 48000, numberOfChannels }
  }
  if (entry.type !== 'mp4a' || !sampleRate || !numberOfChannels) throw Error('Unsupported audio sample entry')
  const esds = child(view, entry, 'esds', 28)
  const es = descriptor(view, esds.payload + 4, 3, esds.end)
  const flags = view.getUint8(es.data + 2)
  let offset = es.data + 3
  if (flags & 128) offset += 2
  if (flags & 64) offset += 1 + view.getUint8(offset)
  if (flags & 32) offset += 2
  const decoder = descriptor(view, offset, 4, es.end)
  const objectType = view.getUint8(decoder.data)
  if (objectType === 0x6b || objectType === 0x69) return { codec: 'mp3', sampleRate, numberOfChannels }
  if (objectType !== 0x40) throw Error('Unsupported MPEG-4 audio codec')
  const asc = descriptor(view, decoder.data + 13, 5, decoder.end)
  const description = bytes.slice(asc.data, asc.end)
  if (description.length < 2) throw Error('Invalid AudioSpecificConfig')
  const type = description[0]! >>> 3
  const audioObjectType = type === 31 ? 32 + ((description[0]! & 7) << 3) + (description[1]! >>> 5) : type
  return { codec: 'mp4a.40.' + audioObjectType, description, sampleRate, numberOfChannels }
}

function timescale(view: DataView, header: Box): number {
  const scale = view.getUint32(header.payload + (view.getUint8(header.payload) === 1 ? 20 : 12))
  if (!scale) throw Error('Invalid media timescale')
  return scale
}

function trackEdit(view: DataView, trak: Box, trackScale: number, movieScale: number) {
  const edits = Array.from(boxes(view, trak.payload, trak.end)).find(box => box.type === 'edts')
  if (!edits) return { editOffset: 0, leadingEmptyEdit: false }
  const elst = child(view, edits, 'elst')
  const version = view.getUint8(elst.payload), count = view.getUint32(elst.payload + 4)
  let pos = elst.payload + 8, editOffset = 0, leadingEmptyEdit = false
  if (version > 1 || count > 2) throw Error('Unsupported edit list')
  for (let i = 0; i < count; i++) {
    const duration = version ? Number(view.getBigUint64(pos)) : view.getUint32(pos)
    const media = version ? Number(view.getBigInt64(pos + 8)) : view.getInt32(pos + 4)
    pos += version ? 16 : 8
    if (view.getInt32(pos) !== 65536 || (media === -1 ? i !== 0 : media < 0 || i !== count - 1)) {
      throw Error('Unsupported media edit')
    }
    if (media === -1) leadingEmptyEdit = true
    editOffset += media === -1 ? duration / movieScale : -media / trackScale
    pos += 4
  }
  return { editOffset, leadingEmptyEdit }
}

export function readMp4AudioTrack(bytes: Uint8Array): Mp4AudioTrack | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const moov = Array.from(boxes(view, 0, view.byteLength)).find(box => box.type === 'moov')
  if (!moov) return null
  const movieScale = timescale(view, child(view, moov, 'mvhd'))
  for (const trak of boxes(view, moov.payload, moov.end)) {
    if (trak.type !== 'trak') continue
    const mdia = child(view, trak, 'mdia')
    if (ascii(view, child(view, mdia, 'hdlr').payload + 8) !== 'soun') continue
    const header = child(view, trak, 'tkhd').payload
    const id = view.getUint32(header + (view.getUint8(header) === 1 ? 20 : 12))
    const scale = timescale(view, child(view, mdia, 'mdhd'))
    const stsd = child(view, child(view, child(view, mdia, 'minf'), 'stbl'), 'stsd')
    if (view.getUint32(stsd.payload + 4) !== 1) throw Error('Ambiguous audio description')
    const [entry] = boxes(view, stsd.payload + 8, stsd.end)
    if (!entry) throw Error('Missing audio description')
    const mvex = child(view, moov, 'mvex')
    const defaults = Array.from(boxes(view, mvex.payload, mvex.end)).find(box =>
      box.type === 'trex' && view.getUint32(box.payload + 4) === id)
    return { id, timescale: scale, ...trackEdit(view, trak, scale, movieScale),
      defaultSize: defaults ? view.getUint32(defaults.payload + 16) : 0,
      defaultDuration: defaults ? view.getUint32(defaults.payload + 12) : 0, config: audioConfig(bytes, view, entry) }
  }
  throw Error('No audio track')
}

export function readMp4AudioPackets(bytes: Uint8Array, track: Mp4AudioTrack, mseOffset: number): AudioPacket[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const top = Array.from(boxes(view, 0, bytes.length)), packets: AudioPacket[] = []
  const dataRanges = top.filter(box => box.type === 'mdat')
  let audioBytes = 0
  for (const moof of top) {
    if (moof.type !== 'moof') continue
    for (const traf of boxes(view, moof.payload, moof.end)) {
      if (traf.type !== 'traf') continue
      const tfhd = child(view, traf, 'tfhd').payload
      if (view.getUint32(tfhd + 4) !== track.id) continue
      const fields = view.getUint32(tfhd) & 0xffffff
      if (fields & 1) throw Error('Absolute file offsets are not supported by MSE')
      let at = tfhd + 8
      if (fields & 2) at += 4
      const defaultDuration = fields & 8 ? view.getUint32(at) : track.defaultDuration
      if (fields & 8) at += 4
      const defaultSize = fields & 16 ? view.getUint32(at) : track.defaultSize
      const tfdt = child(view, traf, 'tfdt').payload
      let dts = view.getUint8(tfdt) === 1 ? Number(view.getBigUint64(tfdt + 4)) : view.getUint32(tfdt + 4)
      let cursor = -1
      for (const run of boxes(view, traf.payload, traf.end)) {
        if (run.type !== 'trun') continue
        const flags = view.getUint32(run.payload) & 0xffffff
        const count = view.getUint32(run.payload + 4)
        if (count > 8192 || packets.length + count > 8192) throw Error('Oversized audio fragment')
        let pos = run.payload + 8
        if (flags & 1) { cursor = moof.start + view.getInt32(pos); pos += 4 }
        if (flags & 4) pos += 4
        const mdat = dataRanges.find(box => cursor >= box.payload && cursor < box.end)
        if (count && !mdat) throw Error('Missing audio data offset')
        for (let i = 0; i < count; i++) {
          const duration = flags & 0x100 ? view.getUint32(pos) : defaultDuration
          if (flags & 0x100) pos += 4
          const size = flags & 0x200 ? view.getUint32(pos) : defaultSize
          if (flags & 0x200) pos += 4
          if (flags & 0x400) pos += 4
          let cts = dts
          if (flags & 0x800) { cts += view.getUint8(run.payload) ? view.getInt32(pos) : view.getUint32(pos); pos += 4 }
          audioBytes += size
          if (!duration || !size || size > 65536 || cursor + size > mdat!.end || pos > run.end ||
            audioBytes > 8 * 1024 * 1024) throw Error('Invalid audio sample')
          packets.push({ start: cts / track.timescale + track.editOffset + mseOffset,
            duration: duration / track.timescale, data: bytes.slice(cursor, cursor + size) })
          cursor += size
          dts += duration
        }
      }
    }
  }
  return packets
}
