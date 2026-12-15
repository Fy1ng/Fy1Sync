import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer as createTcpServer, connect as tcpConnect, type Server as TcpServer, type Socket } from 'node:net'
import { createServer as createTlsServer, type Server as TlsServer } from 'node:tls'
import os from 'node:os'
import path from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mediaEntry } from '../server/mediaAccess'
import { DEFAULT_MEDIA_NETWORK } from '../server/mediaNetworkOptions'
import type { NetworkContext } from '../server/networkPolicy'
import { TEST_TLS_CERT, TEST_TLS_KEY } from '../server/networkTls.testFixture'
import { parseRtmpUrl } from '../src/core/rtmpUrl'
import { BufferManager, parseHlsSegments, type BufferState } from './bufferManager'
import {
  Amf0BudgetError,
  MAX_AMF_PAYLOAD_BYTES,
  decodeAmf0Values,
  encodeAmf0Values,
} from './rtmpAmf'
import {
  ByteQueue,
  MAX_AGGREGATE_TOTAL_TAGS,
  MAX_EXPECTED_VIDEO_LEADIN_BYTES,
  MAX_SEQUENCE_HEADER_BYTES,
  RtmpChunkParser,
  SessionMemoryBudget,
  buildRtmpChunks,
  createRtmpRedirectState,
  detectFlvVideoCodec,
  formatFlvHeader,
  formatFlvTag,
  isSequenceHeaderTag,
  pullRtmp,
  resolveRtmpMaxRedirects,
  stripSetDataFrame,
  type RtmpMediaHint,
  type RtmpMediaInfo,
} from './rtmpClient'

interface FlvTagFixture {
  tagType: number
  timestamp: number
  payload: Buffer
}

function parseFlvFile(bytes: Buffer): FlvTagFixture[] {
  expect(bytes.subarray(0, 3).toString('ascii')).toBe('FLV')
  const dataOffset = bytes.readUInt32BE(5)
  let offset = dataOffset + 4
  const tags: FlvTagFixture[] = []
  while (offset + 11 <= bytes.length) {
    const tagType = bytes[offset]!
    const size = (bytes[offset + 1]! << 16) | (bytes[offset + 2]! << 8) | bytes[offset + 3]!
    const tsLower = (bytes[offset + 4]! << 16) | (bytes[offset + 5]! << 8) | bytes[offset + 6]!
    const tsExt = bytes[offset + 7]!
    const timestamp = (((tsExt << 24) >>> 0) | tsLower) >>> 0
    const start = offset + 11
    const end = start + size
    if (end + 4 > bytes.length) break
    tags.push({ tagType, timestamp, payload: Buffer.from(bytes.subarray(start, end)) })
    offset = end + 4
  }
  return tags
}

interface MockRtmpServerOptions {
  tls?: boolean
  serverChunkSize?: number
  handshakeVersion?: number
  windowAckSize?: number
  sendPing?: boolean
  useAggregate?: boolean
  wrapSetDataFrame?: boolean
  timestampBase?: number
  onConnect?: (params: Record<string, unknown>, reply: (typeId: number, payload: Buffer) => void) => 'handled' | void
  onPlay?: (
    playpath: string,
    streamId: number,
    send: (csid: number, typeId: number, msid: number, payload: Buffer, ts?: number) => void,
    close: () => void,
    socket: Socket,
  ) => void
  tags?: FlvTagFixture[]
}

const activeServers: Array<TcpServer | TlsServer> = []
const activeSockets = new Set<Socket>()

afterEach(async () => {
  for (const socket of activeSockets) socket.destroy()
  activeSockets.clear()
  await Promise.all(activeServers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))))
})

async function startMockRtmpServer(options: MockRtmpServerOptions = {}) {
  const seen = {
    connectApp: '' as string,
    connectTcUrl: '' as string,
    connectParams: {} as Record<string, unknown>,
    playpath: '' as string,
    pingsEchoed: [] as number[],
    acks: [] as number[],
    connections: 0,
  }

  const handleConnection = (socket: Socket) => {
    seen.connections++
    activeSockets.add(socket)
    socket.on('error', () => {})
    socket.once('close', () => activeSockets.delete(socket))
    const parser = new RtmpChunkParser()
    let raw = Buffer.alloc(0)
    let handshakeStage: 'c0c1' | 'c2' | 'done' = 'c0c1'
    const chunkSize = options.serverChunkSize ?? 4096

    const sendMsg = (csid: number, typeId: number, msid: number, payload: Buffer, ts = 0) => {
      if (socket.destroyed) return
      socket.write(buildRtmpChunks(csid, ts, typeId, msid, payload, chunkSize))
    }

    socket.on('data', chunk => {
      const data = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      if (handshakeStage !== 'done') {
        raw = Buffer.concat([raw, data])
        if (handshakeStage === 'c0c1') {
          if (raw.length < 1537) return
          const c1 = raw.subarray(1, 1537)
          raw = raw.subarray(1537)
          const s0 = Buffer.from([options.handshakeVersion ?? 0x03])
          const s1 = Buffer.alloc(1536, 0x22)
          const s2 = Buffer.from(c1)
          socket.write(Buffer.concat([s0, s1, s2]))
          handshakeStage = 'c2'
        }
        if (handshakeStage === 'c2') {
          if (raw.length < 1536) return
          raw = raw.subarray(1536)
          handshakeStage = 'done'
          if (raw.length > 0) {
            const rest = raw
            raw = Buffer.alloc(0)
            parser.feed(rest, onMessage)
          }
        }
        return
      }
      parser.feed(data, onMessage)
    })

    const onMessage = (message: { messageTypeId: number; payload: Buffer }) => {
      if (message.messageTypeId === 1 && message.payload.length >= 4) {
        parser.setChunkSize(message.payload.readUInt32BE(0))
        return
      }
      if (message.messageTypeId === 3 && message.payload.length >= 4) {
        seen.acks.push(message.payload.readUInt32BE(0))
        return
      }
      if (message.messageTypeId === 4 && message.payload.length >= 6 && message.payload.readUInt16BE(0) === 7) {
        seen.pingsEchoed.push(message.payload.readUInt32BE(2))
        return
      }
      if (message.messageTypeId !== 20) return
      const args = decodeAmf0Values(message.payload)
      const cmd = args[0]
      const txId = typeof args[1] === 'number' ? args[1] : 0
      if (cmd === 'connect') {
        const params = (args[2] ?? {}) as Record<string, unknown>
        seen.connectApp = String(params.app ?? '')
        seen.connectTcUrl = String(params.tcUrl ?? '')
        seen.connectParams = params
        const setChunk = Buffer.allocUnsafe(4)
        setChunk.writeUInt32BE(chunkSize, 0)
        socket.write(buildRtmpChunks(2, 0, 1, 0, setChunk, 128))
        if (options.windowAckSize) {
          const ackSize = Buffer.allocUnsafe(4)
          ackSize.writeUInt32BE(options.windowAckSize, 0)
          sendMsg(2, 5, 0, ackSize)
        }
        if (options.onConnect?.(params, (typeId, payload) => sendMsg(3, typeId, 0, payload)) === 'handled') return
        sendMsg(3, 20, 0, encodeAmf0Values(['_result', txId, { fmsVer: 'FMS/3,0,1,123' }, { level: 'status', code: 'NetConnection.Connect.Success' }]))
      } else if (cmd === 'createStream') {
        sendMsg(3, 20, 0, encodeAmf0Values(['_result', txId, null, 1]))
      } else if (cmd === 'play') {
        seen.playpath = String(args[3] ?? '')
        if (options.sendPing) {
          const ping = Buffer.allocUnsafe(6)
          ping.writeUInt16BE(6, 0)
          ping.writeUInt32BE(0x12345678, 2)
          sendMsg(2, 4, 0, ping)
        }
        if (options.onPlay) {
          options.onPlay(seen.playpath, 1, sendMsg, () => socket.end(), socket)
          return
        }
        sendMsg(4, 20, 1, encodeAmf0Values(['onStatus', 0, null, { level: 'status', code: 'NetStream.Play.Start' }]))
        const tags = options.tags ?? []
        const base = options.timestampBase ?? 0
        if (options.useAggregate && tags.length > 0) {
          const subBuffers = tags.map(tag => formatFlvTag(tag.tagType, tag.timestamp, tag.payload))
          const aggregate = Buffer.concat(subBuffers)
          sendMsg(6, 22, 1, aggregate, (tags[0]!.timestamp + base) >>> 0)
        } else {
          for (const tag of tags) {
            const payload = tag.tagType === 18 && options.wrapSetDataFrame
              ? Buffer.concat([encodeAmf0Values(['@setDataFrame']), tag.payload])
              : tag.payload
            const ts = isSequenceHeaderTag(tag.tagType, payload) ? 0 : (tag.timestamp + base) >>> 0
            sendMsg(tag.tagType === 9 ? 6 : 4, tag.tagType, 1, payload, ts)
          }
        }
        const sendEof = () => {
          const eof = Buffer.allocUnsafe(6)
          eof.writeUInt16BE(1, 0)
          eof.writeUInt32BE(1, 2)
          sendMsg(2, 4, 0, eof)
          setTimeout(() => socket.end(), 20)
        }
        if (options.sendPing) setTimeout(sendEof, 30)
        else sendEof()
      }
    }
  }

  const server = options.tls
    ? createTlsServer({ key: TEST_TLS_KEY, cert: TEST_TLS_CERT }, handleConnection)
    : createTcpServer(handleConnection)
  activeServers.push(server)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address() as { port: number }
  return { port: address.port, seen, server }
}

describe('RTMP AMF0 budgets and backing-store chunk memory accounting', () => {
  it('round-trips AMF0 primitives, enforces whole-message node/byte/depth/ref budgets, and rejects Billion-Laughs/cyclic graphs', () => {
    const encoded = encodeAmf0Values([
      'connect',
      1,
      { app: 'live', fpad: false, fourCcList: ['hvc1', 'av01'], nested: { count: 42 } },
      null,
    ])
    expect(decodeAmf0Values(encoded)).toEqual([
      'connect',
      1,
      { app: 'live', fpad: false, fourCcList: ['hvc1', 'av01'], nested: { count: 42 } },
      null,
    ])

    // Prototype pollution keys (genuinely encoded as own AMF0 property keys) are ignored AND charged to byte budget.
    const ownProtoObj = Object.create(null) as Record<string, unknown>
    ownProtoObj['__proto__'] = { polluted: true }
    ownProtoObj['safe'] = 'ok'
    const malicious = encodeAmf0Values([ownProtoObj as never])
    expect(malicious.includes(Buffer.from('__proto__', 'utf8'))).toBe(true)
    const parsed = decodeAmf0Values(malicious)[0] as Record<string, unknown>
    expect(parsed.safe).toBe('ok')
    expect(Object.prototype.hasOwnProperty.call(parsed, '__proto__')).toBe(false)
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()

    // Ignored __proto__ keys STILL count toward MAX_AMF_TOTAL_BYTES (wire size < MAX_AMF_PAYLOAD_BYTES, expanded via refs).
    const protoKey = Buffer.from('__proto__', 'utf8')
    const protoKeyLen = Buffer.allocUnsafe(2)
    protoKeyLen.writeUInt16BE(protoKey.length, 0)
    const protoObjWire = Buffer.concat([
      Buffer.from([0x03]),
      protoKeyLen,
      protoKey,
      encodeAmf0Values(['x'.repeat(50_000)]),
      Buffer.from([0x00, 0x00, 0x09]),
    ])
    const refZero = Buffer.from([0x07, 0x00, 0x00])
    const withinBudgetWire = Buffer.concat([protoObjWire, refZero, refZero, refZero])
    expect(withinBudgetWire.length).toBeLessThan(MAX_AMF_PAYLOAD_BYTES)
    const decodedWithin = decodeAmf0Values(withinBudgetWire)
    expect(decodedWithin).toHaveLength(4)
    expect(Object.prototype.hasOwnProperty.call(decodedWithin[0], '__proto__')).toBe(false)

    const overBudgetWire = Buffer.concat([protoObjWire, refZero, refZero, refZero, refZero, refZero, refZero])
    expect(overBudgetWire.length).toBeLessThan(MAX_AMF_PAYLOAD_BYTES)
    expect(() => decodeAmf0Values(overBudgetWire)).toThrow(/total byte budget/)

    // Whole-message MAX_AMF_ENTRIES spans multiple containers (e.g. 5 objects x 250 entries = 1250 > 1024).
    const multiContainerObjs = Array.from({ length: 5 }, (_, objIdx) => {
      const o: Record<string, number> = {}
      for (let i = 0; i < 250; i++) o[`p${objIdx}_${i}`] = i
      return o
    })
    expect(() => decodeAmf0Values(encodeAmf0Values(multiContainerObjs))).toThrow(Amf0BudgetError)

    // Excessive depth and cyclic values fail in encodeAmf0Values.
    let deep: Record<string, unknown> = { leaf: 1 }
    for (let i = 0; i < 20; i++) deep = { next: deep }
    expect(() => encodeAmf0Values([deep as never])).toThrow(Amf0BudgetError)

    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    expect(() => encodeAmf0Values([cyclic as never])).toThrow(Amf0BudgetError)

    // Oversized AMF payload is rejected immediately.
    expect(() => decodeAmf0Values(Buffer.alloc(MAX_AMF_PAYLOAD_BYTES + 1, 0x05))).toThrow(Amf0BudgetError)

    // Nested strict arrays exceeding MAX_AMF_TOTAL_NODES (4096) are rejected even if each array is <= 1024.
    const makeStrictArray = (items: Buffer[]) => {
      const hdr = Buffer.allocUnsafe(5)
      hdr[0] = 0x0a
      hdr.writeUInt32BE(items.length, 1)
      return Buffer.concat([hdr, ...items])
    }
    const inner200 = makeStrictArray(Array.from({ length: 200 }, () => Buffer.from([0x05])))
    const nestedOverflow = makeStrictArray(Array.from({ length: 25 }, () => inner200))
    expect(() => decodeAmf0Values(nestedOverflow)).toThrow(Amf0BudgetError)

    // Cyclic AMF0 reference (object ref 0 pointing to itself before object end) is rejected.
    const cyclicWire = Buffer.from([
      0x03, // object (ref 0)
      0x00, 0x01, 0x61, // key "a"
      0x07, 0x00, 0x00, // reference -> ref 0 (still unfinished!)
      0x00, 0x00, 0x09, // object end
    ])
    expect(() => decodeAmf0Values(cyclicWire)).toThrow(Amf0BudgetError)

    // Billion-Laughs DAG reference amplification: 14 levels each referencing the previous level twice (2^14 = 16384 nodes).
    const parts: Buffer[] = [makeStrictArray([Buffer.from([0x05]), Buffer.from([0x05])])] // ref 0 (weight 3)
    for (let level = 1; level < 14; level++) {
      const refPrev = Buffer.allocUnsafe(3)
      refPrev[0] = 0x07
      refPrev.writeUInt16BE(level - 1, 1)
      parts.push(makeStrictArray([refPrev, refPrev]))
    }
    expect(() => decodeAmf0Values(Buffer.concat(parts))).toThrow(Amf0BudgetError)

    // Expanded depth overflow via reference chain: ref 0 has subtreeDepth 10, embedded at depth 8 -> 18 > MAX_AMF_DEPTH (16).
    let tenDeep = Buffer.from([0x05])
    for (let i = 0; i < 10; i++) tenDeep = makeStrictArray([tenDeep])
    let wrapper = Buffer.from([0x07, 0x00, 0x00]) // ref 0 (subtreeDepth 10)
    for (let i = 0; i < 8; i++) wrapper = makeStrictArray([wrapper])
    expect(() => decodeAmf0Values(Buffer.concat([tenDeep, wrapper]))).toThrow(Amf0BudgetError)
  })

  it('tracks true backing-store ArrayBuffer bytes with refcount deduplication and unpooled owned allocations', () => {
    const budget = new SessionMemoryBudget(128 * 1024)
    const queue = new ByteQueue(budget)

    // Two 96-byte views sharing a single 65,536-byte ArrayBuffer backing store.
    const backing = Buffer.allocUnsafeSlow(65_536)
    backing.fill(0x41, 0, 96)
    backing.fill(0x42, 96, 192)
    const v1 = backing.subarray(0, 96)
    const v2 = backing.subarray(96, 192)

    queue.push(v1)
    expect(budget.currentBytes).toBe(65_536)
    queue.push(v2)
    // Deduplicated by backing ArrayBuffer identity (still 65,536, not 131,072 or 192).
    expect(budget.currentBytes).toBe(65_536)

    const out1 = Buffer.allocUnsafeSlow(96)
    queue.copyOut(out1, 0, 96)
    expect(out1[0]).toBe(0x41)
    // Removing v1 must NOT release the shared backing store while v2 still pins it.
    expect(budget.currentBytes).toBe(65_536)

    const out2 = Buffer.allocUnsafeSlow(96)
    queue.copyOut(out2, 0, 96)
    expect(out2[0]).toBe(0x42)
    // Only after the last view releases does currentBytes drop to 0.
    expect(budget.currentBytes).toBe(0)

    // Owned allocations use unpooled Buffer.allocUnsafeSlow (exact byteLength, no 8 KiB pool slab).
    const small = budget.allocate(18)
    expect(small.buffer.length).toBe(18)
    expect(small.buffer.buffer.byteLength).toBe(18)
    expect(budget.currentBytes).toBe(18)
    // Idempotent one-shot release prevents double-decrement underflow.
    small.release()
    small.release()
    expect(budget.currentBytes).toBe(0)

    // Allocation exceeding maxBytes fails BEFORE allocating.
    expect(() => budget.allocate(128 * 1024 + 1)).toThrow('RTMP 会话内存超过安全上限')
    expect(budget.currentBytes).toBe(0)
  })

  it('demultiplexes multi-chunk messages with extended timestamps (>= 0xFFFFFF) and byte-by-byte delivery', () => {
    const parser = new RtmpChunkParser()
    parser.setChunkSize(64)
    const payloadA = Buffer.alloc(150, 0xaa)
    const payloadB = Buffer.alloc(130, 0xbb)
    const extendedTs = 0x01020304
    const wire = Buffer.concat([
      buildRtmpChunks(6, extendedTs, 9, 1, payloadA, 64),
      buildRtmpChunks(6, extendedTs + 40, 9, 1, payloadB, 64),
    ])

    const received: Array<{ timestamp: number; payload: Buffer }> = []
    for (let index = 0; index < wire.length; index += 7) {
      parser.feed(wire.subarray(index, Math.min(wire.length, index + 7)), message => {
        received.push({ timestamp: message.timestamp, payload: Buffer.from(message.payload) })
      })
    }
    expect(received).toHaveLength(2)
    expect(received[0]!.timestamp).toBe(extendedTs)
    expect(received[0]!.payload.equals(payloadA)).toBe(true)
    expect(received[1]!.timestamp).toBe(extendedTs + 40)
    expect(received[1]!.payload.equals(payloadB)).toBe(true)
    expect(parser.bufferedBytes).toBe(0)
  })

  it('strips @setDataFrame prefix, detects HEVC/AVC codecs, and formats FLV headers/tags accurately', () => {
    const metadata = encodeAmf0Values(['onMetaData', { width: 1920, height: 1080 }])
    const wrapped = Buffer.concat([encodeAmf0Values(['@setDataFrame']), metadata])
    expect(stripSetDataFrame(wrapped).equals(metadata)).toBe(true)
    expect(stripSetDataFrame(metadata).equals(metadata)).toBe(true)
    expect(formatFlvHeader(true, true)[4]).toBe(0x05)
    expect(formatFlvHeader(false, true)[4]).toBe(0x01)
    expect(detectFlvVideoCodec(Buffer.from([0x90, 0x68, 0x76, 0x63, 0x31]))).toBe('hevc')
    expect(detectFlvVideoCodec(Buffer.from([0x1c, 0x00, 0x00, 0x00, 0x00]))).toBe('hevc')
    expect(detectFlvVideoCodec(Buffer.from([0x17, 0x00, 0x00, 0x00, 0x00]))).toBe('other')
  })

  it('advances timestamps on fmt=3 new messages after fmt=0 and rejects oversized AMF command payloads', () => {
    const parser = new RtmpChunkParser()
    parser.setChunkSize(128)
    const body1 = Buffer.from([1, 2, 3, 4])
    const body2 = Buffer.from([5, 6, 7, 8])
    const body3 = Buffer.from([9, 10, 11, 12])
    const fmt0Normal = buildRtmpChunks(6, 40, 9, 1, body1, 128)
    const fmt3Header = Buffer.from([(3 << 6) | 6])
    const receivedNormal: number[] = []
    parser.feed(Buffer.concat([fmt0Normal, fmt3Header, body2, fmt3Header, body3]), msg => {
      receivedNormal.push(msg.timestamp)
    })
    expect(receivedNormal).toEqual([40, 80, 120])

    // AMF command message length > MAX_AMF_PAYLOAD_BYTES is rejected before allocating assembly buffer.
    const hugeAmfHdr = Buffer.allocUnsafe(12)
    hugeAmfHdr[0] = 3
    hugeAmfHdr[1] = 0; hugeAmfHdr[2] = 0; hugeAmfHdr[3] = 0
    const len = MAX_AMF_PAYLOAD_BYTES + 16
    hugeAmfHdr[4] = (len >>> 16) & 0xff
    hugeAmfHdr[5] = (len >>> 8) & 0xff
    hugeAmfHdr[6] = len & 0xff
    hugeAmfHdr[7] = 20 // MSG_AMF0_COMMAND
    hugeAmfHdr.writeUInt32LE(0, 8)
    expect(() => parser.feed(hugeAmfHdr, () => {})).toThrow('RTMP 控制或元数据消息长度超过安全上限')

    // Enhanced RTMP VideoPacketType.SequenceStart (0) is a sequence header, while Metadata (4) is NOT.
    expect(isSequenceHeaderTag(9, Buffer.from([0x90, 0x68, 0x76, 0x63, 0x31]))).toBe(true)
    expect(isSequenceHeaderTag(9, Buffer.from([0x94, 0x68, 0x76, 0x63, 0x31]))).toBe(false)
  })

  it('enforces session-wide in-flight chunk memory budget and honors pause/resume backpressure', () => {
    const parser = new RtmpChunkParser(600)
    parser.setChunkSize(1)
    expect(() => {
      for (let csid = 4; csid < 10; csid++) {
        const oneByteChunk = Buffer.from(buildRtmpChunks(csid, 10, 9, 1, Buffer.alloc(500, 0xaa), 1).subarray(0, 13))
        const isolated = Buffer.allocUnsafeSlow(oneByteChunk.length)
        oneByteChunk.copy(isolated)
        parser.feed(isolated, () => {})
      }
    }).toThrow('RTMP 会话内存超过安全上限')

    const bpParser = new RtmpChunkParser()
    const batch = Buffer.concat([
      buildRtmpChunks(6, 10, 9, 1, Buffer.from([1, 2]), 128),
      buildRtmpChunks(6, 20, 9, 1, Buffer.from([3, 4]), 128),
      buildRtmpChunks(6, 30, 9, 1, Buffer.from([5, 6]), 128),
    ])
    let paused = false
    const seenTs: number[] = []
    bpParser.feed(batch, msg => {
      seenTs.push(msg.timestamp)
      paused = true
    }, () => paused)
    expect(seenTs).toEqual([10])
    paused = false
    bpParser.pump(msg => {
      seenTs.push(msg.timestamp)
      paused = true
    }, () => paused)
    expect(seenTs).toEqual([10, 20])
    paused = false
    bpParser.pump(msg => { seenTs.push(msg.timestamp) }, () => paused)
    expect(seenTs).toEqual([10, 20, 30])
  })
})

describe('RTMP / RTMPS pull client protocol, ending semantics, redirects and security boundaries', () => {
  const sampleVideoSeq = Buffer.from([0x17, 0x00, 0x00, 0x00, 0x00, 0x01, 0x64, 0x00, 0x1f])
  const sampleHevcSeq = Buffer.from([0x90, 0x68, 0x76, 0x63, 0x31, 0x01, 0x01, 0x60])
  const sampleAudioSeq = Buffer.from([0xaf, 0x00, 0x11, 0x90])
  const sampleVideoFrame = Buffer.from([0x17, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x02, 0x65, 0x88])
  const sampleHevcFrame = Buffer.from([0x91, 0x68, 0x76, 0x63, 0x31, 0x00, 0x00, 0x01, 0x26, 0x01])
  const sampleAudioFrame = Buffer.from([0xaf, 0x01, 0xde, 0xad, 0xbe, 0xef])
  const sampleMeta = encodeAmf0Values(['onMetaData', { width: 320, height: 180 }])

  it('pulls RTMP media via createOutput, strips @setDataFrame, answers Ping & Window ACK, and rebases timestamps', async () => {
    const server = await startMockRtmpServer({
      serverChunkSize: 32,
      windowAckSize: 2048,
      sendPing: true,
      wrapSetDataFrame: true,
      timestampBase: 36_000_000,
      tags: [
        { tagType: 18, timestamp: 0, payload: sampleMeta },
        { tagType: 9, timestamp: 0, payload: sampleVideoSeq },
        { tagType: 8, timestamp: 0, payload: sampleAudioSeq },
        { tagType: 9, timestamp: 0, payload: sampleVideoFrame },
        { tagType: 8, timestamp: 23, payload: sampleAudioFrame },
      ],
    })

    const chunks: Buffer[] = []
    let receivedInfo: RtmpMediaInfo | undefined
    const output = new PassThrough()
    output.on('data', chunk => chunks.push(Buffer.from(chunk)))

    const result = await pullRtmp(
      { url: `rtmp://127.0.0.1:${server.port}/live/room_key?token=SECRET_TOKEN` },
      {
        createOutput: info => { receivedInfo = info; return output },
        signal: new AbortController().signal,
      },
    )
    expect(result).toEqual({ kind: 'ended' })
    expect(receivedInfo).toEqual({ hasAudio: true, hasVideo: true, videoCodec: 'other' })
    expect(server.seen.connectApp).toBe('live')
    expect(server.seen.connectTcUrl).toBe(`rtmp://127.0.0.1:${server.port}/live`)
    expect(server.seen.playpath).toBe('room_key?token=SECRET_TOKEN')
    expect(server.seen.pingsEchoed).toEqual([0x12345678])
    expect(server.seen.acks.length).toBeGreaterThanOrEqual(1)

    const flv = Buffer.concat(chunks)
    expect(flv[4]).toBe(0x05)
    const tags = parseFlvFile(flv)
    expect(tags.map(tag => tag.tagType)).toEqual([18, 9, 8, 9, 8])
    expect(tags[1]!.timestamp).toBe(0)
    expect(tags[2]!.timestamp).toBe(0)
    expect(tags[3]!.timestamp).toBe(1000)
    expect(tags[4]!.timestamp).toBe(1023)
  })

  it('halts parser.pump immediately on ending and safely handles async cb(EIO) + post-callback error event without leak', async () => {
    // 1. Same TCP batch contains Stop followed by a trailing video tag while an earlier write is in flight.
    const batchServer = await startMockRtmpServer({
      onPlay: (_path, streamId, _send, _close, socket) => {
        const start = buildRtmpChunks(4, 0, 20, streamId, encodeAmf0Values(['onStatus', 0, null, { level: 'status', code: 'NetStream.Play.Start' }]), 4096)
        const vSeq = buildRtmpChunks(6, 0, 9, streamId, sampleVideoSeq, 4096)
        const aSeq = buildRtmpChunks(4, 0, 8, streamId, sampleAudioSeq, 4096)
        // Flush triggers once both video and audio are seen; next batch carries Stop + trailing video frame together.
        socket.write(Buffer.concat([start, vSeq, aSeq]))
        setTimeout(() => {
          const stopCmd = buildRtmpChunks(4, 0, 20, streamId, encodeAmf0Values(['onStatus', 0, null, { level: 'status', code: 'NetStream.Play.Stop' }]), 4096)
          const trailingVideo = buildRtmpChunks(6, 200, 9, streamId, sampleVideoFrame, 4096)
          socket.write(Buffer.concat([stopCmd, trailingVideo]))
        }, 15)
      },
    })

    const budget1 = new SessionMemoryBudget()
    const writtenChunks: Buffer[] = []
    let releaseFirstWrite: (() => void) | null = null
    const slowOutput = new Writable({
      write(chunk, _enc, cb) {
        writtenChunks.push(Buffer.from(chunk))
        if (!releaseFirstWrite) {
          releaseFirstWrite = () => cb()
        } else {
          cb()
        }
      },
    })

    const pullPromise = pullRtmp(
      { url: `rtmp://127.0.0.1:${batchServer.port}/live/ending_batch` },
      { output: slowOutput, signal: new AbortController().signal, memoryBudget: budget1 },
    )

    await vi.waitFor(() => expect(releaseFirstWrite).not.toBeNull(), { timeout: 3000 })
    // Give time for Stop + trailingVideo TCP batch to arrive while first write is still in flight.
    await new Promise(resolve => setTimeout(resolve, 60))
    releaseFirstWrite!()

    expect(await pullPromise).toEqual({ kind: 'ended' })
    // Trailing video frame after Stop MUST NOT have been parsed or written.
    expect(parseFlvFile(Buffer.concat(writtenChunks))).toHaveLength(2)
    expect(budget1.currentBytes).toBe(0)

    // 2. Async cb(EIO) during ending drain followed by Node's `'error'` event must reject cleanly without unhandled error or listener leak.
    const eioServer = await startMockRtmpServer({
      onPlay: (_path, streamId, send) => {
        send(4, 20, streamId, encodeAmf0Values(['onStatus', 0, null, { level: 'status', code: 'NetStream.Play.Start' }]))
        send(6, 9, streamId, sampleVideoSeq, 0)
        send(4, 8, streamId, sampleAudioSeq, 0)
        send(4, 20, streamId, encodeAmf0Values(['onStatus', 0, null, { level: 'status', code: 'NetStream.Play.Stop' }]))
      },
    })

    const budget2 = new SessionMemoryBudget()
    let failWrite: (() => void) | null = null
    const failingOutput = new Writable({
      write(_chunk, _enc, cb) {
        failWrite = () => {
          const err = Object.assign(new Error('Simulated EIO'), { code: 'EIO' })
          cb(err)
        }
      },
    })

    const eioPromise = pullRtmp(
      { url: `rtmp://127.0.0.1:${eioServer.port}/live/eio_ending` },
      { output: failingOutput, signal: new AbortController().signal, memoryBudget: budget2 },
    )
    await vi.waitFor(() => expect(failWrite).not.toBeNull(), { timeout: 3000 })
    await new Promise(resolve => setTimeout(resolve, 30))
    failWrite!()

    await expect(eioPromise).rejects.toMatchObject({ failure: { code: 'buffer-failed' } })
    // Wait for Node's nextTick 'error' emission and our setImmediate listener detach.
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setImmediate(resolve))
    expect(budget2.currentBytes).toBe(0)
    expect(failingOutput.listenerCount('error')).toBe(0)
  })

  it('rejects oversized sequence headers, oversized aggregate tag counts, and AMF0 budget attacks during playing', async () => {
    const hugeSeqServer = await startMockRtmpServer({
      onPlay: (_path, streamId, send) => {
        send(4, 20, streamId, encodeAmf0Values(['onStatus', 0, null, { level: 'status', code: 'NetStream.Play.Start' }]))
        const oversizedSeq = Buffer.concat([Buffer.from([0x17, 0x00, 0x00, 0x00, 0x00]), Buffer.alloc(MAX_SEQUENCE_HEADER_BYTES + 16, 0x33)])
        send(6, 9, streamId, oversizedSeq, 0)
      },
    })
    await expect(pullRtmp(
      { url: `rtmp://127.0.0.1:${hugeSeqServer.port}/live/huge_seq` },
      { output: new PassThrough(), signal: new AbortController().signal },
    )).rejects.toMatchObject({ failure: { code: 'rtmp-protocol-error', nonRetryable: true } })

    const hugeAggServer = await startMockRtmpServer({
      onPlay: (_path, streamId, send) => {
        send(4, 20, streamId, encodeAmf0Values(['onStatus', 0, null, { level: 'status', code: 'NetStream.Play.Start' }]))
        const tinyTag = formatFlvTag(8, 0, sampleAudioFrame)
        const payload = Buffer.concat(Array.from({ length: MAX_AGGREGATE_TOTAL_TAGS + 5 }, () => tinyTag))
        send(6, 22, streamId, payload, 0)
      },
    })
    const aggOut = new PassThrough()
    aggOut.resume()
    await expect(pullRtmp(
      { url: `rtmp://127.0.0.1:${hugeAggServer.port}/live/huge_agg` },
      { output: aggOut, signal: new AbortController().signal },
    )).rejects.toMatchObject({ failure: { code: 'rtmp-protocol-error', nonRetryable: true } })

    // AMF0 Billion-Laughs payload sent AFTER entering `phase === 'playing'` MUST fail (never swallowed).
    const playingAmfBomb = await startMockRtmpServer({
      onPlay: (_path, streamId, send) => {
        send(4, 20, streamId, encodeAmf0Values(['onStatus', 0, null, { level: 'status', code: 'NetStream.Play.Start' }]))
        const makeStrictArray = (items: Buffer[]) => {
          const hdr = Buffer.allocUnsafe(5)
          hdr[0] = 0x0a
          hdr.writeUInt32BE(items.length, 1)
          return Buffer.concat([hdr, ...items])
        }
        const parts: Buffer[] = [makeStrictArray([Buffer.from([0x05]), Buffer.from([0x05])])]
        for (let i = 1; i < 14; i++) {
          const refPrev = Buffer.allocUnsafe(3)
          refPrev[0] = 0x07
          refPrev.writeUInt16BE(i - 1, 1)
          parts.push(makeStrictArray([refPrev, refPrev]))
        }
        send(4, 20, streamId, Buffer.concat(parts))
      },
    })
    await expect(pullRtmp(
      { url: `rtmp://127.0.0.1:${playingAmfBomb.port}/live/amf_bomb` },
      { output: new PassThrough(), signal: new AbortController().signal },
    )).rejects.toMatchObject({ failure: { code: 'rtmp-protocol-error', nonRetryable: true } })

    // AMF0 Billion-Laughs inside MSG_AMF0_DATA (both standalone and inside MSG_AGGREGATE) MUST fail with rtmp-protocol-error.
    const makeAmfMetaBomb = () => {
      const makeStrictArray = (items: Buffer[]) => {
        const hdr = Buffer.allocUnsafe(5)
        hdr[0] = 0x0a
        hdr.writeUInt32BE(items.length, 1)
        return Buffer.concat([hdr, ...items])
      }
      const parts: Buffer[] = [encodeAmf0Values(['onMetaData']), makeStrictArray([Buffer.from([0x05]), Buffer.from([0x05])])]
      for (let i = 1; i < 14; i++) {
        const refPrev = Buffer.allocUnsafe(3)
        refPrev[0] = 0x07
        refPrev.writeUInt16BE(i - 1, 1)
        parts.push(makeStrictArray([refPrev, refPrev]))
      }
      return Buffer.concat(parts)
    }
    const metaBombStandalone = await startMockRtmpServer({
      onPlay: (_path, streamId, send) => {
        send(4, 20, streamId, encodeAmf0Values(['onStatus', 0, null, { level: 'status', code: 'NetStream.Play.Start' }]))
        send(4, 18, streamId, makeAmfMetaBomb(), 0)
      },
    })
    const metaBombOut = new PassThrough()
    await expect(pullRtmp(
      { url: `rtmp://127.0.0.1:${metaBombStandalone.port}/live/meta_bomb` },
      { output: metaBombOut, signal: new AbortController().signal },
    )).rejects.toMatchObject({ failure: { code: 'rtmp-protocol-error', nonRetryable: true } })
    expect(metaBombOut.readableLength).toBe(0)

    const metaBombAgg = await startMockRtmpServer({
      onPlay: (_path, streamId, send) => {
        send(4, 20, streamId, encodeAmf0Values(['onStatus', 0, null, { level: 'status', code: 'NetStream.Play.Start' }]))
        send(6, 22, streamId, formatFlvTag(18, 0, makeAmfMetaBomb()), 0)
      },
    })
    const aggMetaOut = new PassThrough()
    await expect(pullRtmp(
      { url: `rtmp://127.0.0.1:${metaBombAgg.port}/live/agg_meta_bomb` },
      { output: aggMetaOut, signal: new AbortController().signal },
    )).rejects.toMatchObject({ failure: { code: 'rtmp-protocol-error', nonRetryable: true } })
    expect(aggMetaOut.readableLength).toBe(0)
  })

  it('releases backing stores cleanly on shiftOwned/flushPendingTags failures and keeps onOutputError attached through async _destroy', async () => {
    // 1. ByteQueue.shiftOwned() leaves head owned when budget.allocate throws, so clear() restores currentBytes to 0.
    const smallBudget = new SessionMemoryBudget(128)
    const queue = new ByteQueue(smallBudget)
    const backing = Buffer.allocUnsafeSlow(100)
    queue.push(backing)
    queue.copyOut(Buffer.alloc(10), 0, 10) // offset=10, remaining=90; 100 + 90 > 128 -> allocate throws
    expect(() => queue.shiftOwned()).toThrow()
    expect(smallBudget.currentBytes).toBe(100)
    queue.clear()
    expect(smallBudget.currentBytes).toBe(0)

    // 2. First large FLV tag triggering flushPendingTags() when createOutput throws releases all handles (currentBytes === 0).
    const bigTagBudget = new SessionMemoryBudget(4 * 1024 * 1024)
    const bigTagServer = await startMockRtmpServer({
      onPlay: (_path, streamId, send) => {
        send(4, 20, streamId, encodeAmf0Values(['onStatus', 0, null, { level: 'status', code: 'NetStream.Play.Start' }]))
        send(4, 8, streamId, sampleAudioSeq, 0)
        // Push a >512 KiB audio payload so pendingBytes + tagSize > FLV_HEADER_BUFFER_MAX_BYTES triggers flushPendingTags().
        send(4, 8, streamId, Buffer.concat([Buffer.from([0xaf, 0x01]), Buffer.alloc(600 * 1024, 0x44)]), 20)
      },
    })
    await expect(pullRtmp(
      { url: `rtmp://127.0.0.1:${bigTagServer.port}/live/create_fail` },
      {
        createOutput: () => { throw new Error('synthetic createOutput failure') },
        signal: new AbortController().signal,
        memoryBudget: bigTagBudget,
      },
    )).rejects.toThrow('synthetic createOutput failure')
    expect(bigTagBudget.currentBytes).toBe(0)

    // 3. Custom Writable with delayed async _destroy emits error after destroyed=true -> must NOT become unhandled error.
    let lateErrorEmitted = false
    const asyncDestroyOutput = new Writable({
      write(_chunk, _enc, cb) {
        this.destroy(Object.assign(new Error('delayed destroy EIO'), { code: 'EIO' }))
        cb(Object.assign(new Error('write EIO'), { code: 'EIO' }))
      },
      destroy(err, cb) {
        setTimeout(() => {
          lateErrorEmitted = true
          cb(err)
        }, 25)
      },
    })
    const destroyServer = await startMockRtmpServer({
      tags: [
        { tagType: 9, timestamp: 0, payload: sampleVideoSeq },
        { tagType: 8, timestamp: 0, payload: sampleAudioSeq },
        { tagType: 9, timestamp: 40, payload: sampleVideoFrame },
      ],
    })
    await expect(pullRtmp(
      { url: `rtmp://127.0.0.1:${destroyServer.port}/live/async_destroy` },
      { output: asyncDestroyOutput, signal: new AbortController().signal },
    )).rejects.toMatchObject({ failure: { code: 'buffer-failed' } })
    await vi.waitFor(() => expect(lateErrorEmitted).toBe(true), { timeout: 1000 })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(asyncDestroyOutput.listenerCount('error')).toBe(0)

    // 4. Pre-media 302 redirect (same-origin /live/entry -> /live/edge_target) calls source.onRedirect so subsequent reconnect starts on redirected edge without false loop.
    let edgePlayCount = 0
    let sameOriginUrl = ''
    const sameOriginServer = await startMockRtmpServer({
      onConnect: (params, reply) => {
        if (params.app === 'entry') {
          reply(20, encodeAmf0Values(['_error', 1, null, {
            level: 'error',
            code: 'NetConnection.Connect.Rejected',
            ex: { code: 302, redirect: sameOriginUrl },
          }]))
          return 'handled'
        }
        return
      },
      onPlay: (_path, streamId, send, close) => {
        edgePlayCount += 1
        send(4, 20, streamId, encodeAmf0Values(['onStatus', 0, null, { level: 'status', code: 'NetStream.Play.Start' }]))
        send(6, 9, streamId, sampleVideoSeq, 0)
        send(4, 8, streamId, sampleAudioSeq, 0)
        send(6, 9, streamId, sampleVideoFrame, 40)
        setTimeout(close, 15)
      },
    })
    const entryUrl = `rtmp://127.0.0.1:${sameOriginServer.port}/entry/start`
    sameOriginUrl = `rtmp://127.0.0.1:${sameOriginServer.port}/live/edge_target`
    const parsedEntry = parseRtmpUrl(entryUrl)
    if (!parsedEntry.ok) throw new Error('expected valid entry URL')
    const sharedAccess = mediaEntry(parsedEntry.url.href)
    const sharedRedirects = createRtmpRedirectState(parsedEntry.url)
    const notifiedRedirects: string[] = []
    const out1 = new PassThrough(); out1.resume()
    await expect(pullRtmp(
      {
        url: entryUrl,
        mediaAccess: sharedAccess,
        redirectState: sharedRedirects,
        onRedirect: next => notifiedRedirects.push(next),
      },
      { output: out1, signal: new AbortController().signal },
    )).resolves.toEqual({ kind: 'ended' })
    expect(notifiedRedirects).toEqual([sameOriginUrl])
    // Reconnecting directly to notified edge with mediaChild (entry:false) and same redirectState succeeds (no false loop).
    const out2 = new PassThrough(); out2.resume()
    await expect(pullRtmp(
      {
        url: notifiedRedirects[0]!,
        mediaAccess: { scope: sharedAccess.scope, entry: false },
        redirectState: sharedRedirects,
      },
      { output: out2, signal: new AbortController().signal },
    )).resolves.toEqual({ kind: 'ended' })
    expect(edgePlayCount).toBe(2)

    // 5. Through BufferManager's production pullRtmp wiring, rtmp.maxRedirects=0 rejects the very first redirect immediately.
    const redirectRoot = await mkdtemp(path.join(os.tmpdir(), 'syncer-rtmp-maxredir-'))
    const redirectManager = new BufferManager({ userDataDir: redirectRoot, ffmpegPath: 'fake-ffmpeg', maxReconnects: 2, backoffMs: [50] })
    const redirectStates: BufferState[] = []
    redirectManager.subscribe(s => { if (s.role === 'official') redirectStates.push(s) })
    try {
      await redirectManager.start('official', async () => ({
        url: entryUrl,
        rtmp: { url: entryUrl, maxRedirects: 0 },
        fmp4: true,
        network: { route: async () => ({ kind: 'direct' }), media: DEFAULT_MEDIA_NETWORK },
      }))
      await vi.waitFor(() => {
        expect(redirectStates.some(s => s.state === 'failed')).toBe(true)
      }, { timeout: 5000 })
      expect(redirectStates.at(-1)).toMatchObject({
        state: 'failed',
        retriesRemaining: 0,
        failure: { code: 'redirect-limit' },
      })
    } finally {
      await redirectManager.dispose()
      await rm(redirectRoot, { recursive: true, force: true })
    }
  })

  it('enforces absolute handshake deadline even when peer trickles bytes and classifies terminal vs retryable RTMP errors', async () => {
    const trickleServer = createTcpServer(socket => {
      activeSockets.add(socket)
      socket.on('error', () => {})
      socket.once('close', () => activeSockets.delete(socket))
      const timer = setInterval(() => {
        if (!socket.destroyed) socket.write(Buffer.from([0x03]))
      }, 25)
      socket.once('close', () => clearInterval(timer))
    })
    activeServers.push(trickleServer)
    await new Promise<void>(resolve => trickleServer.listen(0, '127.0.0.1', resolve))
    const tricklePort = (trickleServer.address() as { port: number }).port

    await expect(pullRtmp(
      { url: `rtmp://127.0.0.1:${tricklePort}/live/trickle` },
      { output: new PassThrough(), signal: new AbortController().signal, connectTimeoutMs: 120 },
    )).rejects.toMatchObject({ failure: { stage: 'connect', code: 'connection-timeout' } })

    // Terminal Connect.Rejected has nonRetryable: true, whereas transient/unrecognized _error stays retryable.
    const terminalRej = await startMockRtmpServer({
      onConnect: (_params, reply) => {
        reply(20, encodeAmf0Values(['_error', 1, null, { level: 'error', code: 'NetConnection.Connect.Rejected', description: 'SECRET_KEY' }]))
        return 'handled'
      },
    })
    await expect(pullRtmp(
      { url: `rtmp://127.0.0.1:${terminalRej.port}/live/SECRET_KEY` },
      { output: new PassThrough(), signal: new AbortController().signal },
    )).rejects.toSatisfy((error: unknown) => {
      const json = JSON.stringify(error)
      const f = (error as { failure?: { code?: string; nonRetryable?: boolean } }).failure
      return !json.includes('SECRET_KEY') && f?.code === 'rtmp-rejected' && f?.nonRetryable === true
    })

    const transientErr = await startMockRtmpServer({
      onConnect: (_params, reply) => {
        reply(20, encodeAmf0Values(['_error', 1, null, { level: 'error', code: 'NetConnection.Connect.TemporaryOverload' }]))
        return 'handled'
      },
    })
    await expect(pullRtmp(
      { url: `rtmp://127.0.0.1:${transientErr.port}/live/transient` },
      { output: new PassThrough(), signal: new AbortController().signal },
    )).rejects.toSatisfy((error: unknown) => {
      const f = (error as { failure?: { code?: string; nonRetryable?: boolean } }).failure
      return f?.code === 'rtmp-rejected' && f?.nonRetryable !== true
    })
  })

  it('enforces redirect policies: maxRedirects=0, rtmps->rtmp downgrade blocking, canonical port loops, and cross-run limits', async () => {
    expect(resolveRtmpMaxRedirects(0, 4)).toBe(0)
    expect(resolveRtmpMaxRedirects(Number.NaN, 4)).toBe(0)
    expect(resolveRtmpMaxRedirects(undefined, 0)).toBe(4)
    expect(resolveRtmpMaxRedirects(undefined, 20)).toBe(8)

    const dest = await startMockRtmpServer({
      tags: [
        { tagType: 9, timestamp: 0, payload: sampleVideoSeq },
        { tagType: 8, timestamp: 0, payload: sampleAudioSeq },
      ],
    })
    let redirectLocation = `rtmp://127.0.0.1:${dest.port}/live/final`
    const redirector = await startMockRtmpServer({
      onConnect: (_params, reply) => {
        reply(20, encodeAmf0Values(['_error', 1, null, {
          level: 'error',
          code: 'NetConnection.Connect.Rejected',
          ex: { code: 302, redirect: redirectLocation },
        }]))
        return 'handled'
      },
    })

    // maxRedirects=0 strictly rejects even 1 redirect.
    await expect(pullRtmp(
      { url: `rtmp://127.0.0.1:${redirector.port}/live/start` },
      { output: new PassThrough(), signal: new AbortController().signal, maxRedirects: 0 },
    )).rejects.toMatchObject({ failure: { code: 'redirect-limit', nonRetryable: true } })

    // rtmps -> rtmp downgrade is blocked deterministically.
    const tlsRedirector = await startMockRtmpServer({
      tls: true,
      onConnect: (_params, reply) => {
        reply(20, encodeAmf0Values(['_error', 1, null, {
          level: 'error',
          code: 'NetConnection.Connect.Rejected',
          ex: { code: 302, redirect: `rtmp://fixture.invalid:${dest.port}/live/downgraded` },
        }]))
        return 'handled'
      },
    })
    await expect(pullRtmp(
      { url: `rtmps://fixture.invalid:${tlsRedirector.port}/live/start` },
      {
        output: new PassThrough(),
        signal: new AbortController().signal,
        network: { route: async () => ({ kind: 'direct' }), media: DEFAULT_MEDIA_NETWORK },
        resolve: async () => ['127.0.0.1'],
        ca: TEST_TLS_CERT,
      },
    )).rejects.toMatchObject({ failure: { code: 'policy-rejected', nonRetryable: true } })

    // Canonical default-port loop detection (rtmp://127.0.0.1:1935/live/a -> rtmp://127.0.0.1/live/a).
    const initialParsed = parseRtmpUrl('rtmp://127.0.0.1:1935/live/a')
    expect(initialParsed.ok).toBe(true)
    const sharedState = createRtmpRedirectState(initialParsed.ok ? initialParsed.url : undefined as never)
    redirectLocation = 'rtmp://127.0.0.1/live/a'
    await expect(pullRtmp(
      { url: `rtmp://127.0.0.1:${redirector.port}/live/start`, redirectState: sharedState },
      { output: new PassThrough(), signal: new AbortController().signal },
    )).rejects.toMatchObject({ failure: { code: 'redirect-limit', nonRetryable: true } })
  })

  it('blocks hop-0 public-hostname-to-private-IP on BOTH direct and proxied paths under allowPrivate=false and pins proxied IPs', async () => {
    const tlsDest = await startMockRtmpServer({
      tls: true,
      tags: [
        { tagType: 9, timestamp: 0, payload: sampleVideoSeq },
        { tagType: 8, timestamp: 0, payload: sampleAudioSeq },
      ],
    })
    let redirectLocation = `rtmp://rebind-private.example:${tlsDest.port}/live/blocked`
    const redirector = await startMockRtmpServer({
      onConnect: (_params, reply) => {
        reply(20, encodeAmf0Values(['_error', 1, null, {
          level: 'error',
          code: 'NetConnection.Connect.Rejected',
          ex: { code: 302, redirect: redirectLocation },
        }]))
        return 'handled'
      },
    })

    const connectTargets: string[] = []
    const proxy = createTcpServer(client => {
      activeSockets.add(client)
      client.on('error', () => {})
      client.once('close', () => activeSockets.delete(client))
      let buf = Buffer.alloc(0)
      client.on('data', function onHeader(chunk) {
        buf = Buffer.concat([buf, typeof chunk === 'string' ? Buffer.from(chunk) : chunk])
        const end = buf.indexOf('\r\n\r\n')
        if (end === -1) return
        client.removeListener('data', onHeader)
        const head = buf.subarray(0, end).toString('latin1')
        const match = /^CONNECT\s+([^:]+):(\d+)\s+HTTP\/1\.1/.exec(head)
        connectTargets.push(`${match![1]}:${match![2]}`)
        const targetPort = Number(match![2])
        const upstream = tcpConnect(targetPort, '127.0.0.1')
        activeSockets.add(upstream)
        upstream.once('connect', () => {
          client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
          const rest = buf.subarray(end + 4)
          if (rest.length > 0) upstream.write(rest)
          client.pipe(upstream)
          upstream.pipe(client)
        })
        upstream.on('error', () => client.destroy())
        client.on('error', () => upstream.destroy())
      })
    })
    activeServers.push(proxy)
    await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve))
    const proxyPort = (proxy.address() as { port: number }).port

    const directStrict: NetworkContext = {
      route: async () => ({ kind: 'direct' }),
      media: { ...DEFAULT_MEDIA_NETWORK, allowPrivate: false },
    }
    const proxiedStrict: NetworkContext = {
      route: async () => ({ kind: 'http', proxyUrl: `http://127.0.0.1:${proxyPort}/` }),
      media: { ...DEFAULT_MEDIA_NETWORK, allowPrivate: false },
    }

    // Hop-0 direct public hostname resolving to 127.0.0.1 MUST be blocked (no regression of main hop-0 protection).
    await expect(pullRtmp(
      { url: `rtmp://evil-public.example:${redirector.port}/live/start` },
      { output: new PassThrough(), signal: new AbortController().signal, network: directStrict, resolve: async () => ['127.0.0.1'] },
    )).rejects.toMatchObject({ failure: { stage: 'resolve', code: 'media-network-boundary', nonRetryable: true } })

    // Hop-0 proxied public hostname resolving to 127.0.0.1 MUST be blocked BEFORE contacting the proxy.
    await expect(pullRtmp(
      { url: `rtmp://evil-public.example:${redirector.port}/live/start` },
      { output: new PassThrough(), signal: new AbortController().signal, network: proxiedStrict, resolve: async () => ['127.0.0.1'] },
    )).rejects.toMatchObject({ failure: { stage: 'resolve', code: 'media-network-boundary', nonRetryable: true } })
    expect(connectTargets).toEqual([])

    // Hop-0 proxied public hostname with local DNS failure fails closed with media-network-boundary.
    await expect(pullRtmp(
      { url: `rtmp://dns-fail.example:${redirector.port}/live/start` },
      { output: new PassThrough(), signal: new AbortController().signal, network: proxiedStrict, resolve: async () => { throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }) } },
    )).rejects.toMatchObject({ failure: { stage: 'resolve', code: 'media-network-boundary', nonRetryable: true } })
    expect(connectTargets).toEqual([])

    // Hop-0 proxied public hostname resolves to 93.184.216.34 -> pins IP in CONNECT, then blocks private redirect target.
    await expect(pullRtmp(
      { url: `rtmp://entry.example:${redirector.port}/live/start` },
      {
        output: new PassThrough(),
        signal: new AbortController().signal,
        network: proxiedStrict,
        resolve: async host => (host === 'rebind-private.example' ? ['127.0.0.1'] : ['93.184.216.34']),
      },
    )).rejects.toMatchObject({ failure: { stage: 'resolve', code: 'media-network-boundary', nonRetryable: true } })
    expect(connectTargets).toEqual([`93.184.216.34:${redirector.port}`])

    // Proxied 302 redirect to validated public IP pins IP while verifying RTMPS certificate against original hostname.
    connectTargets.length = 0
    redirectLocation = `rtmps://fixture.invalid:${tlsDest.port}/live/pinned_tls`
    const chunks: Buffer[] = []
    const out = new PassThrough()
    out.on('data', c => chunks.push(Buffer.from(c)))
    await pullRtmp(
      { url: `rtmp://entry.example:${redirector.port}/live/start` },
      {
        output: out,
        signal: new AbortController().signal,
        network: proxiedStrict,
        resolve: async () => ['93.184.216.34'],
        ca: TEST_TLS_CERT,
      },
    )
    expect(connectTargets).toEqual([
      `93.184.216.34:${redirector.port}`,
      `93.184.216.34:${tlsDest.port}`,
    ])
    expect(parseFlvFile(Buffer.concat(chunks))).toHaveLength(2)

    // Reconnect on previously public origin blocks loopback rebinding even on hop 0.
    connectTargets.length = 0
    const reconnectAccess = mediaEntry(`rtmps://fixture.invalid:${tlsDest.port}/live/pinned_tls`)
    reconnectAccess.scope.permits(new URL(`rtmps://fixture.invalid:${tlsDest.port}/live/pinned_tls`), ['93.184.216.34'], true, true)
    await expect(pullRtmp(
      { url: `rtmps://fixture.invalid:${tlsDest.port}/live/pinned_tls`, mediaAccess: reconnectAccess },
      { output: new PassThrough(), signal: new AbortController().signal, network: proxiedStrict, resolve: async () => ['127.0.0.1'], ca: TEST_TLS_CERT },
    )).rejects.toMatchObject({ failure: { stage: 'resolve', code: 'media-network-boundary', nonRetryable: true } })
    expect(connectTargets).toEqual([])
  })

  it('rejects oversized SOCKS5 handshake garbage, clears stale HEVC hint on AVC arrival, and bounds expected-video audio lead-in', async () => {
    const garbageSocks = createTcpServer(client => {
      activeSockets.add(client)
      client.on('error', () => {})
      client.once('data', () => {
        client.write(Buffer.alloc(20 * 1024, 0x05))
      })
    })
    activeServers.push(garbageSocks)
    await new Promise<void>(resolve => garbageSocks.listen(0, '127.0.0.1', resolve))
    const garbagePort = (garbageSocks.address() as { port: number }).port

    await expect(pullRtmp(
      { url: 'rtmp://127.0.0.1:1935/live/test' },
      {
        output: new PassThrough(),
        signal: new AbortController().signal,
        network: { route: async () => ({ kind: 'socks5', proxyUrl: `socks5://127.0.0.1:${garbagePort}/` }), media: DEFAULT_MEDIA_NETWORK },
      },
    )).rejects.toMatchObject({ failure: { stage: 'proxy', code: 'proxy-rejected' } })

    // Pre-header AVC arrival clears stale HEVC hint immediately without triggering relaunch.
    const preHeaderAvcServer = await startMockRtmpServer({
      tags: [
        { tagType: 9, timestamp: 0, payload: sampleVideoSeq },
        { tagType: 8, timestamp: 0, payload: sampleAudioSeq },
        { tagType: 9, timestamp: 40, payload: sampleVideoFrame },
      ],
    })
    const preHints: RtmpMediaHint[] = []
    let preInfo: RtmpMediaInfo | undefined
    const preResult = await pullRtmp(
      {
        url: `rtmp://127.0.0.1:${preHeaderAvcServer.port}/live/avc_after_hevc`,
        videoCodecHint: 'hevc',
        onMediaHint: h => preHints.push(h),
      },
      {
        createOutput: info => { preInfo = info; return new PassThrough() },
        signal: new AbortController().signal,
      },
    )
    expect(preResult).toEqual({ kind: 'ended' })
    expect(preHints).toEqual([{ videoCodec: null, relaunch: false }])
    expect(preInfo?.videoCodec).toBe('other')

    // Post-header delayed AVC after flushing with stale HEVC hint MUST clear hint and return media-hint-relaunch.
    const delayedAvcServer = await startMockRtmpServer({
      onPlay: (_path, streamId, send) => {
        send(4, 20, streamId, encodeAmf0Values(['onStatus', 0, null, { level: 'status', code: 'NetStream.Play.Start' }]))
        send(4, 8, streamId, sampleAudioSeq, 0)
        // Push 16 audio frames (> FLV_HEADER_BUFFER_MAX_TAGS = 16) so header flushes with stale videoCodecHint='hevc'.
        for (let i = 1; i <= 16; i++) {
          send(4, 8, streamId, sampleAudioFrame, i * 23)
        }
        // Then send delayed AVC video.
        setTimeout(() => {
          send(6, 9, streamId, sampleVideoSeq, 400)
          send(6, 9, streamId, sampleVideoFrame, 440)
        }, 20)
      },
    })
    const postHints: RtmpMediaHint[] = []
    let postInfo: RtmpMediaInfo | undefined
    const postResult = await pullRtmp(
      {
        url: `rtmp://127.0.0.1:${delayedAvcServer.port}/live/delayed_avc`,
        videoCodecHint: 'hevc',
        onMediaHint: h => postHints.push(h),
      },
      {
        createOutput: info => { postInfo = info; return new PassThrough() },
        signal: new AbortController().signal,
      },
    )
    expect(postInfo?.videoCodec).toBe('hevc')
    expect(postResult).toEqual({ kind: 'media-hint-relaunch' })
    expect(postHints).toEqual([{ expectVideo: true, videoCodec: null, relaunch: true }])

    // Post-header delayed HEVC after flushing without HEVC hint triggers relaunch with videoCodec: 'hevc'.
    const delayedHevcServer = await startMockRtmpServer({
      onPlay: (_path, streamId, send) => {
        send(4, 20, streamId, encodeAmf0Values(['onStatus', 0, null, { level: 'status', code: 'NetStream.Play.Start' }]))
        send(4, 8, streamId, sampleAudioSeq, 0)
        for (let i = 1; i <= 16; i++) send(4, 8, streamId, sampleAudioFrame, i * 23)
        setTimeout(() => {
          send(6, 9, streamId, sampleHevcSeq, 400)
          send(6, 9, streamId, sampleHevcFrame, 440)
        }, 20)
      },
    })
    const hevcHints: RtmpMediaHint[] = []
    const hevcResult = await pullRtmp(
      { url: `rtmp://127.0.0.1:${delayedHevcServer.port}/live/delayed_hevc`, onMediaHint: h => hevcHints.push(h) },
      { createOutput: () => new PassThrough(), signal: new AbortController().signal },
    )
    expect(hevcResult).toEqual({ kind: 'media-hint-relaunch' })
    expect(hevcHints).toEqual([{ expectVideo: true, videoCodec: 'hevc', relaunch: true }])

    // Audio-only lead-in exceeding MAX_EXPECTED_VIDEO_LEADIN_BYTES (1.5 MiB) when expectVideo=true fails deterministically.
    const audioFloodServer = await startMockRtmpServer({
      onPlay: (_path, streamId, send) => {
        send(4, 20, streamId, encodeAmf0Values(['onStatus', 0, null, { level: 'status', code: 'NetStream.Play.Start' }]))
        send(4, 8, streamId, sampleAudioSeq, 0)
        const bigAudio = Buffer.concat([Buffer.from([0xaf, 0x01]), Buffer.alloc(64 * 1024, 0x55)])
        const count = Math.ceil(MAX_EXPECTED_VIDEO_LEADIN_BYTES / bigAudio.length) + 2
        for (let i = 1; i <= count; i++) {
          send(4, 8, streamId, bigAudio, i * 20)
        }
      },
    })
    await expect(pullRtmp(
      { url: `rtmp://127.0.0.1:${audioFloodServer.port}/live/audio_flood`, expectVideo: true },
      { createOutput: () => { const out = new PassThrough(); out.resume(); return out }, signal: new AbortController().signal },
    )).rejects.toMatchObject({ failure: { code: 'media-format-invalid', nonRetryable: true } })
  })
})

describe('RTMP / RTMPS end-to-end streaming into real FFmpeg BufferManager', () => {
  const installedBundledFfmpeg = process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, 'Programs', 'Fy1Sync', 'resources', 'tools', 'ffmpeg', 'ffmpeg.exe')
    : ''
  const mainBundledFfmpeg = path.resolve(process.cwd(), '../Fy1Sync/.packaging/tools/ffmpeg/ffmpeg.exe')
  const localBundledFfmpeg = path.resolve(process.cwd(), '.packaging/tools/ffmpeg/ffmpeg.exe')
  const ffmpeg = process.env.STREAM_SYNC_FFMPEG
    || (existsSync(localBundledFfmpeg)
      ? localBundledFfmpeg
      : existsSync(mainBundledFfmpeg)
        ? mainBundledFfmpeg
        : installedBundledFfmpeg && existsSync(installedBundledFfmpeg)
          ? installedBundledFfmpeg
          : 'ffmpeg')
  const fixtureFfmpeg = process.env.STREAM_SYNC_FIXTURE_FFMPEG || 'ffmpeg'
  const available = [fixtureFfmpeg, ffmpeg].every(tool => {
    try { execFileSync(tool, ['-version'], { stdio: 'ignore', windowsHide: true, timeout: 10_000 }); return true }
    catch { return false }
  })

  it.skipIf(!available)('bridges real H.264+AAC RTMP, RTMPS, audio-only AAC, delayed-video relaunch, and Enhanced RTMP HEVC (hvc1) into valid fMP4 HLS', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'syncer-rtmp-e2e-'))
    const sampleFlv = path.join(root, 'sample.flv')
    const audioOnlyFlv = path.join(root, 'audio-only.flv')
    try {
      execFileSync(fixtureFfmpeg, [
        '-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
        '-t', '5', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '60', '-keyint_min', '60', '-sc_threshold', '0',
        '-c:a', 'aac', '-f', 'flv', sampleFlv,
      ], { windowsHide: true, timeout: 20_000, stdio: 'pipe' })
      const tags = parseFlvFile(await readFile(sampleFlv))
      expect(tags.length).toBeGreaterThan(50)

      // 1. H.264+AAC over RTMP and RTMPS
      for (const tls of [false, true]) {
        const server = await startMockRtmpServer({
          tls,
          wrapSetDataFrame: true,
          timestampBase: 7_200_000,
          tags,
        })
        const manager = new BufferManager({
          userDataDir: path.join(root, tls ? 'buf-rtmps' : 'buf-rtmp'),
          ffmpegPath: ffmpeg,
          pollIntervalMs: 100,
          readySeconds: 2,
          maxReconnects: 0,
          ...(tls ? {
            dns: async () => ['127.0.0.1'],
            pullRtmp: (src, opts) => pullRtmp(src, { ...opts, ca: TEST_TLS_CERT }),
          } : {}),
        })
        const states: BufferState[] = []
        manager.subscribe(state => { if (state.role === 'official') states.push(state) })
        try {
          const rtmpUrl = tls
            ? `rtmps://fixture.invalid:${server.port}/live/streamer_main?token=PRIVATE_KEY`
            : `rtmp://127.0.0.1:${server.port}/live/streamer_main?token=PRIVATE_KEY`
          const started = await manager.start('official', async () => ({
            url: rtmpUrl,
            rtmp: { url: rtmpUrl },
            fmp4: true,
            network: { route: async () => ({ kind: 'direct' }), media: DEFAULT_MEDIA_NETWORK },
          }))

          await vi.waitFor(() => {
            expect(states.some(state => state.state === 'ready' && state.hasVideo === true && (state.completeSegments ?? 0) >= 2)).toBe(true)
          }, { timeout: 15_000, interval: 100 })

          const playlistResponse = await manager.handle(new Request(started.url))
          expect(playlistResponse.status).toBe(200)
          const parsed = parseHlsSegments(await playlistResponse.text())
          expect(parsed.segments.length).toBeGreaterThanOrEqual(2)
          expect(parsed.segments.every(seg => seg.init === 'init_0.mp4')).toBe(true)

          const initBytes = Buffer.from(await (await manager.handle(new Request(new URL('init_0.mp4', started.url).href))).arrayBuffer())
          const segBytes = Buffer.from(await (await manager.handle(new Request(new URL(parsed.segments[0]!.uri, started.url).href))).arrayBuffer())
          expect(initBytes.includes(Buffer.from('ftyp'))).toBe(true)
          expect(initBytes.includes(Buffer.from('moov'))).toBe(true)
          expect(segBytes.includes(Buffer.from('moof'))).toBe(true)
          expect(segBytes.includes(Buffer.from('mdat'))).toBe(true)
          expect(JSON.stringify(states)).not.toContain('PRIVATE_KEY')
        } finally {
          await manager.dispose()
        }
      }

      // 2. Audio-only AAC RTMP
      execFileSync(fixtureFfmpeg, [
        '-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
        '-t', '5', '-c:a', 'aac', '-f', 'flv', audioOnlyFlv,
      ], { windowsHide: true, timeout: 20_000, stdio: 'pipe' })
      const audioTags = parseFlvFile(await readFile(audioOnlyFlv))
      const audioServer = await startMockRtmpServer({ tags: audioTags })
      const audioManager = new BufferManager({
        userDataDir: path.join(root, 'buf-audio'),
        ffmpegPath: ffmpeg,
        pollIntervalMs: 100,
        readySeconds: 2,
        maxReconnects: 0,
      })
      const audioStates: BufferState[] = []
      audioManager.subscribe(s => { if (s.role === 'official') audioStates.push(s) })
      try {
        const url = `rtmp://127.0.0.1:${audioServer.port}/live/radio`
        await audioManager.start('official', async () => ({
          url, rtmp: { url }, fmp4: true,
          network: { route: async () => ({ kind: 'direct' }), media: DEFAULT_MEDIA_NETWORK },
        }))
        await vi.waitFor(() => {
          expect(audioStates.some(s => s.state === 'ready' && s.audioOnly === true && (s.completeSegments ?? 0) >= 1)).toBe(true)
        }, { timeout: 15_000, interval: 100 })
      } finally {
        await audioManager.dispose()
      }

      // 3. Delayed video (>400ms audio lead-in on Run 0) -> triggers hint relaunch (NO failed state!) -> Run 1 produces ready video!
      const audioOnlyPrefix = tags.filter(t => t.tagType === 8).slice(0, 25)
      const videoAndAudio = tags.filter(t => t.tagType === 8 || t.tagType === 9)
      const delayedServer = await startMockRtmpServer({
        onPlay: (_path, streamId, send, close) => {
          send(4, 20, streamId, encodeAmf0Values(['onStatus', 0, null, { level: 'status', code: 'NetStream.Play.Start' }]))
          if (delayedServer.seen.connections === 1) {
            // Run 0: emit 25 audio tags first so FLV header flushes audio-only, then send video to trigger media-hint-relaunch.
            for (const tag of audioOnlyPrefix) send(4, tag.tagType, streamId, tag.payload, tag.timestamp)
            setTimeout(() => {
              const firstVideo = videoAndAudio.find(t => t.tagType === 9)!
              send(6, 9, streamId, firstVideo.payload, 600)
            }, 40)
          } else {
            // Run 1: emit audio lead-in briefly, then full A/V stream so expectVideo waits & succeeds with video!
            for (const tag of audioOnlyPrefix.slice(0, 12)) send(4, tag.tagType, streamId, tag.payload, tag.timestamp)
            setTimeout(() => {
              for (const tag of videoAndAudio) send(tag.tagType === 9 ? 6 : 4, tag.tagType, streamId, tag.payload, tag.timestamp)
              setTimeout(close, 50)
            }, 80)
          }
        },
      })
      const delayedManager = new BufferManager({
        userDataDir: path.join(root, 'buf-delayed'),
        ffmpegPath: ffmpeg,
        pollIntervalMs: 100,
        readySeconds: 2,
        maxReconnects: 0,
      })
      const delayedStates: BufferState[] = []
      delayedManager.subscribe(s => { if (s.role === 'official') delayedStates.push(s) })
      try {
        const url = `rtmp://127.0.0.1:${delayedServer.port}/live/delayed_avc`
        await delayedManager.start('official', async () => ({
          url, rtmp: { url }, fmp4: true,
          network: { route: async () => ({ kind: 'direct' }), media: DEFAULT_MEDIA_NETWORK },
        }))
        await vi.waitFor(() => {
          expect(delayedStates.some(s => s.state === 'ready' && s.hasVideo === true && (s.completeSegments ?? 0) >= 2)).toBe(true)
        }, { timeout: 15_000, interval: 100 })
        expect(delayedServer.seen.connections).toBe(2)
        expect(delayedStates.some(s => s.state === 'failed')).toBe(false)
      } finally {
        await delayedManager.dispose()
      }

      // 3b. Delayed audio: EVERY connection sends an identical 5-second video-only lead-in (> FFmpeg 2s probe window)
      // before audio arrives -> Run 0 triggers expectAudio relaunch, Run 1 holds & rebases GOP so init contains BOTH avc1 and mp4a!
      const longFlv = path.join(root, 'sample-9s.flv')
      execFileSync(fixtureFfmpeg, [
        '-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
        '-t', '9', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '60', '-keyint_min', '60', '-sc_threshold', '0',
        '-c:a', 'aac', '-f', 'flv', longFlv,
      ], { windowsHide: true, timeout: 25_000, stdio: 'pipe' })
      const longTags = parseFlvFile(await readFile(longFlv))
      const longAvTags = longTags.filter(t => t.tagType === 8 || t.tagType === 9)
      const audioConfigTag = longAvTags.find(t => t.tagType === 8 && t.payload[0] === 0xaf && t.payload[1] === 0x00)!
      const fiveSecVideoLeadIn = longAvTags.filter(t => t.tagType === 9 && t.timestamp < 5000)
      const postFiveSecAv = longAvTags.filter(t => t.timestamp >= 5000)
      const delayedAudioServer = await startMockRtmpServer({
        onPlay: (_path, streamId, send, close) => {
          send(4, 20, streamId, encodeAmf0Values(['onStatus', 0, null, { level: 'status', code: 'NetStream.Play.Start' }]))
          // Both Run 0 and Run 1 send the exact same 5-second video-only lead-in (> FFmpeg's 2s analyzeduration).
          for (const tag of fiveSecVideoLeadIn) send(6, 9, streamId, tag.payload, tag.timestamp)
          setTimeout(() => {
            send(4, 8, streamId, audioConfigTag.payload, 0)
            for (const tag of postFiveSecAv) send(tag.tagType === 9 ? 6 : 4, tag.tagType, streamId, tag.payload, tag.timestamp)
            setTimeout(close, 50)
          }, 50)
        },
      })
      const delayedAudioManager = new BufferManager({
        userDataDir: path.join(root, 'buf-delayed-audio'),
        ffmpegPath: ffmpeg,
        pollIntervalMs: 100,
        readySeconds: 2,
        maxReconnects: 0,
      })
      const delayedAudioStates: BufferState[] = []
      delayedAudioManager.subscribe(s => { if (s.role === 'official') delayedAudioStates.push(s) })
      try {
        const url = `rtmp://127.0.0.1:${delayedAudioServer.port}/live/delayed_audio`
        const started = await delayedAudioManager.start('official', async () => ({
          url, rtmp: { url }, fmp4: true,
          network: { route: async () => ({ kind: 'direct' }), media: DEFAULT_MEDIA_NETWORK },
        }))
        await vi.waitFor(() => {
          expect(delayedAudioStates.some(s => s.state === 'ready' && s.hasVideo === true && (s.completeSegments ?? 0) >= 2)).toBe(true)
        }, { timeout: 15_000, interval: 100 })
        expect(delayedAudioServer.seen.connections).toBe(2)
        expect(delayedAudioStates.some(s => s.state === 'failed')).toBe(false)
        const pl = parseHlsSegments(await (await delayedAudioManager.handle(new Request(started.url))).text())
        const initName = pl.segments.at(-1)!.init!
        const initBytes = Buffer.from(await (await delayedAudioManager.handle(new Request(new URL(initName, started.url).href))).arrayBuffer())
        expect(initBytes.includes(Buffer.from('avc1'))).toBe(true)
        expect(initBytes.includes(Buffer.from('mp4a'))).toBe(true)
      } finally {
        await delayedAudioManager.dispose()
      }

      // 3c. Boundary regression: first audio frame crossing 512 KiB pendingBytes limit AND repeated metadata flood while waiting for audio.
      const firstPostAudioFrame = postFiveSecAv.find(t => t.tagType === 8)!
      const videoConfigTag = fiveSecVideoLeadIn.find(t => t.payload[0] === 0x17 && t.payload[1] === 0x00)!
      // Build a padded video frame so pendingBytes leaves only ~30 bytes before 512 KiB right when the first audio frame arrives!
      const hugeMetadataPayload = encodeAmf0Values(['onMetaData', { comment: 'm'.repeat(160_000) }])
      const boundaryChunks: Buffer[] = []
      const boundaryBudget = new SessionMemoryBudget(8 * 1024 * 1024)
      const boundaryServer = await startMockRtmpServer({
        onPlay: (_path, streamId, send, close) => {
          send(4, 20, streamId, encodeAmf0Values(['onStatus', 0, null, { level: 'status', code: 'NetStream.Play.Start' }]))
          // Send videoConfigTag FIRST so sawVideo=true exercises post-video removePendingConfigOfType replacement across 5 x 160 KiB metadata tags (~800 KiB total > 512 KiB).
          send(6, 9, streamId, videoConfigTag.payload, 0)
          for (let i = 0; i < 5; i++) {
            const payload = i === 4 ? encodeAmf0Values(['onMetaData', { comment: `LAST_META_${'m'.repeat(160_000 - 10)}` }]) : hugeMetadataPayload
            send(4, 18, streamId, payload, 0)
          }
          // Fill remaining budget within ~30 bytes of 512 KiB using video frames before audio arrives at t=5013ms.
          const currentUsed = (15 + hugeMetadataPayload.length) + (15 + videoConfigTag.payload.length) + (15 + audioConfigTag.payload.length)
          const targetFill = 512 * 1024 - 30 - currentUsed
          const recentKeyframes = fiveSecVideoLeadIn.filter(t => t.timestamp >= 4000)
          const kfTag = recentKeyframes[0]!
          const padSize = Math.max(0, targetFill - (15 + kfTag.payload.length) - 15)
          send(6, 9, streamId, kfTag.payload, kfTag.timestamp)
          if (padSize > 5) {
            // Non-keyframe AVC NALU padding frame right after keyframe so pendingBytes sits 30 bytes below 512 KiB.
            send(6, 9, streamId, Buffer.concat([Buffer.from([0x27, 0x01, 0x00, 0x00, 0x00]), Buffer.alloc(padSize - 5, 0x00)]), kfTag.timestamp + 33)
          }
          send(4, 8, streamId, audioConfigTag.payload, 0)
          // First audio media frame (~208 bytes) strictly crosses 512 KiB boundary at ts=5013ms!
          send(4, 8, streamId, firstPostAudioFrame.payload, firstPostAudioFrame.timestamp)
          for (const tag of postFiveSecAv.slice(0, 60)) {
            send(tag.tagType === 9 ? 6 : 4, tag.tagType, streamId, tag.payload, tag.timestamp)
          }
          setTimeout(close, 30)
        },
      })
      const boundaryOut = new Writable({
        write(chunk: Buffer, _enc, cb) {
          boundaryChunks.push(Buffer.from(chunk))
          cb()
        },
      })
      await expect(pullRtmp(
        { url: `rtmp://127.0.0.1:${boundaryServer.port}/live/boundary_512k`, expectAudio: true },
        { output: boundaryOut, signal: new AbortController().signal, memoryBudget: boundaryBudget },
      )).resolves.toEqual({ kind: 'ended' })
      expect(boundaryBudget.currentBytes).toBe(0)
      // Initial flush chunk (13-byte FLV header + pending tags) MUST NOT exceed 13 + 512 KiB despite 800 KiB metadata flood,
      // and must retain the latest replaced metadata tag.
      expect(boundaryChunks[0]!.length).toBeLessThanOrEqual(13 + 512 * 1024)
      expect(boundaryChunks[0]!.includes(Buffer.from('LAST_META_'))).toBe(true)
      // First audio media tag in output FLV must be rebased (<= 1500ms), NEVER raw >= 5000ms!
      const parsedBoundaryFlv = parseFlvFile(Buffer.concat(boundaryChunks))
      const emittedAudioMedia = parsedBoundaryFlv.find(t => t.tagType === 8 && !(t.payload[0] === 0xaf && t.payload[1] === 0x00))
      expect(emittedAudioMedia).toBeDefined()
      expect(emittedAudioMedia!.timestamp).toBeLessThanOrEqual(1500)

      // Also verify the boundary-crossing 5s-lead-in stream (pendingBytes = 512 KiB - 30 right before first audio frame) muxes into BOTH avc1 and mp4a with real FFmpeg!
      const boundaryFfmpegServer = await startMockRtmpServer({
        onPlay: (_path, streamId, send, close) => {
          send(4, 20, streamId, encodeAmf0Values(['onStatus', 0, null, { level: 'status', code: 'NetStream.Play.Start' }]))
          const meta200k = encodeAmf0Values(['onMetaData', { comment: 'p'.repeat(200_000) }])
          send(4, 18, streamId, meta200k, 0)
          for (const tag of fiveSecVideoLeadIn) send(6, 9, streamId, tag.payload, tag.timestamp)
          const recentGop = fiveSecVideoLeadIn.filter(t => t.timestamp >= 4000)
          const usedBeforeFiller = (15 + meta200k.length)
            + (15 + videoConfigTag.payload.length)
            + recentGop.reduce((sum, t) => sum + 15 + t.payload.length, 0)
            + (15 + audioConfigTag.payload.length)
          // Insert a valid H.264 Filler Data NALU (type 12 = 0x0c) frame so pendingBytes sits exactly 30 bytes under 512 KiB.
          const fillerPayloadLen = Math.max(12, 512 * 1024 - 30 - usedBeforeFiller - 15)
          const naluLen = fillerPayloadLen - 9 // 5-byte FLV AVC header + 4-byte AVCC length prefix
          const fillerBody = Buffer.alloc(fillerPayloadLen, 0xff)
          fillerBody[0] = 0x27; fillerBody[1] = 0x01; fillerBody[2] = 0x00; fillerBody[3] = 0x00; fillerBody[4] = 0x00
          fillerBody.writeUInt32BE(naluLen, 5)
          fillerBody[9] = 0x0c
          fillerBody[fillerPayloadLen - 1] = 0x80
          send(6, 9, streamId, fillerBody, 4990)
          send(4, 8, streamId, audioConfigTag.payload, 0)
          for (const tag of postFiveSecAv) send(tag.tagType === 9 ? 6 : 4, tag.tagType, streamId, tag.payload, tag.timestamp)
          setTimeout(close, 50)
        },
      })
      const boundaryManager = new BufferManager({
        userDataDir: path.join(root, 'buf-boundary-audio'),
        ffmpegPath: ffmpeg,
        pollIntervalMs: 100,
        readySeconds: 2,
        maxReconnects: 0,
      })
      const boundaryStates: BufferState[] = []
      boundaryManager.subscribe(s => { if (s.role === 'official') boundaryStates.push(s) })
      try {
        const url = `rtmp://127.0.0.1:${boundaryFfmpegServer.port}/live/boundary_ffmpeg`
        const started = await boundaryManager.start('official', async () => ({
          url, rtmp: { url, expectAudio: true }, fmp4: true,
          network: { route: async () => ({ kind: 'direct' }), media: DEFAULT_MEDIA_NETWORK },
        }))
        await vi.waitFor(() => {
          expect(boundaryStates.some(s => s.state === 'ready' && s.hasVideo === true && (s.completeSegments ?? 0) >= 2)).toBe(true)
        }, { timeout: 15_000, interval: 100 })
        const pl = parseHlsSegments(await (await boundaryManager.handle(new Request(started.url))).text())
        const initName = pl.segments.at(-1)!.init!
        const initBytes = Buffer.from(await (await boundaryManager.handle(new Request(new URL(initName, started.url).href))).arrayBuffer())
        expect(initBytes.includes(Buffer.from('avc1'))).toBe(true)
        expect(initBytes.includes(Buffer.from('mp4a'))).toBe(true)
      } finally {
        await boundaryManager.dispose()
      }

      // 4. Enhanced RTMP HEVC (hvc1) if fixture FFmpeg has libx265 -> verify fMP4 init uses `hvc1` and NOT `hev1`.
      const hevcFlv = path.join(root, 'sample-hevc.flv')
      let hevcGenerated = false
      try {
        execFileSync(fixtureFfmpeg, [
          '-hide_banner', '-loglevel', 'error',
          '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30',
          '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
          '-t', '5', '-c:v', 'libx265', '-preset', 'ultrafast', '-x265-params', 'keyint=60:min-keyint=60:scenecut=0:log-level=error',
          '-c:a', 'aac', '-f', 'flv', hevcFlv,
        ], { windowsHide: true, timeout: 25_000, stdio: 'pipe' })
        hevcGenerated = true
      } catch {
        hevcGenerated = false
      }
      if (hevcGenerated) {
        const hevcTags = parseFlvFile(await readFile(hevcFlv))
        const hevcServer = await startMockRtmpServer({ tags: hevcTags })
        const hevcManager = new BufferManager({
          userDataDir: path.join(root, 'buf-hevc'),
          ffmpegPath: ffmpeg,
          pollIntervalMs: 100,
          readySeconds: 2,
          maxReconnects: 0,
        })
        const hevcStates: BufferState[] = []
        hevcManager.subscribe(s => { if (s.role === 'official') hevcStates.push(s) })
        try {
          const url = `rtmp://127.0.0.1:${hevcServer.port}/live/hevc_main`
          const started = await hevcManager.start('official', async () => ({
            url, rtmp: { url }, fmp4: true,
            network: { route: async () => ({ kind: 'direct' }), media: DEFAULT_MEDIA_NETWORK },
          }))
          await vi.waitFor(() => {
            expect(hevcStates.some(s => s.state === 'ready' && s.hasVideo === true && (s.completeSegments ?? 0) >= 2)).toBe(true)
          }, { timeout: 15_000, interval: 100 })
          const playlistText = await (await hevcManager.handle(new Request(started.url))).text()
          const parsed = parseHlsSegments(playlistText)
          const initName = parsed.segments[0]!.init!
          const initBytes = Buffer.from(await (await hevcManager.handle(new Request(new URL(initName, started.url).href))).arrayBuffer())
          expect(initBytes.includes(Buffer.from('hvc1'))).toBe(true)
          expect(initBytes.includes(Buffer.from('hev1'))).toBe(false)
        } finally {
          await hevcManager.dispose()
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 60_000)
})
