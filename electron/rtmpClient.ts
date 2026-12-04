/**
 * Self-contained RTMP 1.0 / RTMPS pull client that bridges live media directly
 * into an FLV byte stream for FFmpeg's `pipe:0` (`-f flv`).
 *
 * Security & resource boundaries:
 * - Direct connections resolve DNS once and dial strictly pinned IPs checked against `MediaAccessScope`.
 * - Proxied connections enforce fail-closed local DNS resolution & IP pinning under `allowPrivate=false`
 *   for every target except a hop-0 explicitly local entry matching `access.scope.origin`.
 * - PAC queries see only `scheme://host/` so playpath stream keys never reach PAC scripts.
 * - Server-initiated 302 redirects share cross-run `RtmpRedirectState` with canonical-href loop
 *   detection, `rtmps -> rtmp` downgrade blocking, and explicit `maxRedirects=0` enforcement.
 * - `SessionMemoryBudget` accounts for true underlying `ArrayBuffer` backing stores (deduplicated
 *   by backing identity with refcounts) and uses unpooled `Buffer.allocUnsafeSlow` for owned buffers,
 *   guaranteeing total retained backing memory never exceeds 32 MiB.
 * - Error messages never echo raw URLs, stream keys, query parameters, or tokens.
 */

import { randomBytes } from 'node:crypto'
import { createConnection, isIP, isIPv4, isIPv6, type LookupFunction, type Socket } from 'node:net'
import { connect as tlsConnect, type TLSSocket } from 'node:tls'
import type { Writable } from 'node:stream'
import { parseRtmpUrl, type ParsedRtmpUrl, type RtmpProtocol } from '../src/core/rtmpUrl'
import { mediaEntry, type MediaAccess } from '../server/mediaAccess'
import { mediaTlsPolicy } from '../server/mediaNetworkOptions'
import { StreamFailureError, classifyNetworkFailure } from '../server/networkFailure'
import { directNetwork, routeCandidates, type NetworkContext, type NetworkRoute } from '../server/networkPolicy'
import { AUTO_SELECT_FAMILY_ATTEMPT_TIMEOUT_MS, DEFAULT_CONNECT_TIMEOUT_MS, isProxyConnectFailure, markProxyConnectFailure } from '../server/proxyDispatcher'
import { dnsResolver, type Resolver } from '../server/safeFetch'
import { Amf0BudgetError, MAX_AMF_PAYLOAD_BYTES, decodeAmf0Values, encodeAmf0Values, type Amf0Value } from './rtmpAmf'

export interface RtmpMediaInfo {
  hasAudio: boolean
  hasVideo: boolean
  videoCodec?: 'hevc' | 'other'
}

export interface RtmpMediaHint {
  expectVideo?: boolean
  expectAudio?: boolean
  /** `'hevc'` sets HEVC hint; `null` explicitly clears a stale HEVC hint (e.g. when AVC arrives). */
  videoCodec?: 'hevc' | null
  /** True when the current run must relaunch to apply updated container/codec parameters. */
  relaunch?: boolean
}

export interface RtmpRedirectState {
  count: number
  visited: Set<string>
  initialProtocol: RtmpProtocol
}

export type RtmpPullResult =
  | { kind: 'ended' }
  | { kind: 'media-hint-relaunch' }

export interface RtmpSource {
  url: string
  mediaAccess?: MediaAccess
  redirectState?: RtmpRedirectState
  /** Explicit RTMP redirect cap override (0 blocks the very first redirect). */
  maxRedirects?: number
  expectVideo?: boolean
  expectAudio?: boolean
  videoCodecHint?: 'hevc'
  /** Called if the server issues a valid 302 redirect (pre-media or mid-playback) so the next run targets it. */
  onRedirect?: (nextUrl: string) => void
  /** Called when audio/video presence or codec hint changes (pre-header update or post-header relaunch). */
  onMediaHint?: (hint: RtmpMediaHint) => void
}

export interface PullRtmpOptions {
  /** Direct pre-created output writable (mutually optional with `createOutput`). */
  output?: Writable
  /** Lazy factory invoked once right before writing the FLV header + initial tags. */
  createOutput?: (info: RtmpMediaInfo) => Writable
  signal: AbortSignal
  network?: NetworkContext
  resolve?: Resolver
  maxRedirects?: number
  connectTimeoutMs?: number
  idleTimeoutMs?: number
  /** Maximum time allowed while paused on output backpressure (0 disables internal backpressure timer). */
  backpressureTimeoutMs?: number
  /** Ignore EPIPE/ERR_STREAM_DESTROYED after FLV header is written (only for FFmpeg stdin shutdown). */
  ignoreOutputEpipe?: boolean
  /** Optional trusted CA certificates (primarily for isolated TLS tests). */
  ca?: string | Buffer | Array<string | Buffer>
  /** Called when raw RTMP socket bytes arrive (progress tracking only; never marks packet progress). */
  onBytes?: (bytes: number) => void
  /** Called when FLV bytes are handed to `output.write` (pipe-write tracking only). */
  onPipeWrite?: (bytes: number) => void
  /** Optional external budget instance (primarily for white-box memory accounting tests). */
  memoryBudget?: SessionMemoryBudget
}

const HANDSHAKE_SIZE = 1536
const DEFAULT_CHUNK_SIZE = 128
const OUTGOING_CHUNK_SIZE = 4096
const CLIENT_WINDOW_ACK_SIZE = 2_500_000
const MAX_RTMP_MESSAGE_BYTES = 16 * 1024 * 1024
const MAX_CHUNK_STREAMS = 1024
export const MAX_SESSION_BUFFER_BYTES = 32 * 1024 * 1024
const MAX_SOCKET_WRITE_QUEUE_BYTES = 1 * 1024 * 1024
const MAX_PROXY_HEADER_BYTES = 16 * 1024
const MAX_DNS_ADDRESSES = 64
const DEFAULT_MAX_REDIRECTS = 4
export const MAX_RTMP_REDIRECTS = 8
const DEFAULT_IDLE_TIMEOUT_MS = 25_000
const DEFAULT_BACKPRESSURE_TIMEOUT_MIN_MS = 60_000
const ENDING_DRAIN_MIN_TIMEOUT_MS = 10_000
const FLV_HEADER_BUFFER_MAX_TAGS = 16
const FLV_EXPECTED_VIDEO_MAX_TAGS = 64
const FLV_HEADER_BUFFER_MAX_BYTES = 512 * 1024
const FLV_HEADER_FLUSH_DELAY_MS = 300
export const FLV_EXPECTED_VIDEO_WAIT_MS = 2_000
export const MAX_EXPECTED_VIDEO_LEADIN_BYTES = 1_536 * 1024
export const FLV_EXPECTED_AUDIO_WAIT_MS = 8_000
const FLV_EXPECTED_AUDIO_RECENT_GOP_MS = 1_500
export const MAX_EXPECTED_AUDIO_LEADIN_BYTES = 8 * 1024 * 1024
export const MAX_SEQUENCE_HEADER_BYTES = 64 * 1024
export const MAX_AGGREGATE_TOTAL_TAGS = 4096
export const MAX_AGGREGATE_TAGS_PER_SLICE = 64

const MSG_SET_CHUNK_SIZE = 1
const MSG_ABORT = 2
const MSG_ACK = 3
const MSG_USER_CONTROL = 4
const MSG_WINDOW_ACK_SIZE = 5
const MSG_SET_PEER_BANDWIDTH = 6
const MSG_AUDIO = 8
const MSG_VIDEO = 9
const MSG_AMF3_DATA = 15
const MSG_AMF3_COMMAND = 17
const MSG_AMF0_DATA = 18
const MSG_AMF0_COMMAND = 20
const MSG_AGGREGATE = 22

const USER_CTRL_STREAM_EOF = 1
const USER_CTRL_SET_BUFFER_LENGTH = 3
const USER_CTRL_PING_REQUEST = 6
const USER_CTRL_PING_RESPONSE = 7

// Exact deterministic RTMP refusal status codes (unrecognized errors remain retryable).
const TERMINAL_RTMP_NOT_FOUND_CODES = new Set([
  'NetStream.Play.StreamNotFound',
  'NetStream.Play.BadName',
])
const TERMINAL_RTMP_REJECTED_CODES = new Set([
  'NetConnection.Connect.Rejected',
  'NetConnection.Connect.InvalidApp',
  'NetStream.Play.Failed',
  'NetStream.Failed',
])

// AMF0 string "@setDataFrame": marker 0x02, length 0x000d, ASCII bytes.
const SET_DATA_FRAME_PREFIX = Buffer.from([
  0x02, 0x00, 0x0d,
  0x40, 0x73, 0x65, 0x74, 0x44, 0x61, 0x74, 0x61, 0x46, 0x72, 0x61, 0x6d, 0x65,
])

const CONNECT_CODES = new Set([
  'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT',
])

// Only advertise Enhanced RTMP video codecs supported by the bundled FFmpeg + fMP4 pipeline.
const ENHANCED_RTMP_FOURCC = ['hvc1', 'av01', 'vp09'] as const

export interface OwnedBuffer {
  readonly buffer: Buffer
  release(): void
}

/**
 * Backing-store reference-counted session memory budget.
 *
 * External views (such as TCP receive chunks) are deduplicated by their underlying
 * `ArrayBufferLike` identity and freed only when the last retained view releases.
 * Owned allocations use unpooled `Buffer.allocUnsafeSlow(size)` so `buffer.byteLength === size`
 * with zero hidden 8 KiB Node Buffer-pool slab amplification.
 */
export class SessionMemoryBudget {
  private readonly backingRefs = new Map<ArrayBufferLike, { byteLength: number; refs: number }>()
  private _currentBytes = 0
  private _peakBytes = 0

  constructor(readonly maxBytes = MAX_SESSION_BUFFER_BYTES) {}

  get currentBytes(): number {
    return this._currentBytes
  }

  get peakBytes(): number {
    return this._peakBytes
  }

  hasBacking(backing: ArrayBufferLike): boolean {
    return this.backingRefs.has(backing)
  }

  retain(buf: Buffer): OwnedBuffer {
    const backing = buf.buffer
    const backingSize = backing.byteLength
    if (backingSize === 0) {
      return { buffer: buf, release: () => {} }
    }
    const existing = this.backingRefs.get(backing)
    if (existing) {
      existing.refs += 1
    } else {
      if (this._currentBytes + backingSize > this.maxBytes) {
        throw new StreamFailureError({
          stage: 'connect',
          code: 'rtmp-protocol-error',
          message: 'RTMP 会话内存超过安全上限',
          nonRetryable: true,
        })
      }
      this.backingRefs.set(backing, { byteLength: backingSize, refs: 1 })
      this._currentBytes += backingSize
      if (this._currentBytes > this._peakBytes) this._peakBytes = this._currentBytes
    }
    let released = false
    return {
      buffer: buf,
      release: () => {
        if (released) return
        released = true
        const current = this.backingRefs.get(backing)
        if (!current) return
        current.refs -= 1
        if (current.refs <= 0) {
          this.backingRefs.delete(backing)
          this._currentBytes = Math.max(0, this._currentBytes - current.byteLength)
        }
      },
    }
  }

  allocate(size: number): OwnedBuffer {
    if (size <= 0) {
      return { buffer: Buffer.alloc(0), release: () => {} }
    }
    if (this._currentBytes + size > this.maxBytes) {
      throw new StreamFailureError({
        stage: 'connect',
        code: 'rtmp-protocol-error',
        message: 'RTMP 会话内存超过安全上限',
        nonRetryable: true,
      })
    }
    const buf = Buffer.allocUnsafeSlow(size)
    return this.retain(buf)
  }
}

export function createRtmpRedirectState(initial: ParsedRtmpUrl): RtmpRedirectState {
  return {
    count: 0,
    visited: new Set([initial.canonicalHref]),
    initialProtocol: initial.protocol,
  }
}

export function resolveRtmpMaxRedirects(override?: number, mediaMaxRedirects?: number): number {
  if (override !== undefined) {
    if (!Number.isFinite(override)) return 0
    return Math.max(0, Math.min(Math.trunc(override), MAX_RTMP_REDIRECTS))
  }
  if (mediaMaxRedirects !== undefined) {
    if (!Number.isFinite(mediaMaxRedirects) || mediaMaxRedirects <= 0) return DEFAULT_MAX_REDIRECTS
    return Math.max(0, Math.min(Math.trunc(mediaMaxRedirects), MAX_RTMP_REDIRECTS))
  }
  return DEFAULT_MAX_REDIRECTS
}

function applyRtmpRedirect(
  state: RtmpRedirectState,
  current: ParsedRtmpUrl,
  rawLocation: string,
  maxRedirects: number,
): ParsedRtmpUrl {
  const next = parseRtmpUrl(rawLocation)
  if (!next.ok) {
    throw new StreamFailureError({
      stage: 'resolve',
      code: next.reason === 'bad-scheme' ? 'bad-scheme' : 'invalid-url',
      message: 'RTMP 重定向目标地址无效',
      nonRetryable: true,
    })
  }
  if ((state.initialProtocol === 'rtmps:' || current.protocol === 'rtmps:') && next.url.protocol === 'rtmp:') {
    throw new StreamFailureError({
      stage: 'resolve',
      code: 'policy-rejected',
      message: '拒绝从 RTMPS 降级重定向到未加密的 RTMP 地址',
      nonRetryable: true,
    })
  }
  if (state.visited.has(next.url.canonicalHref)) {
    throw new StreamFailureError({
      stage: 'connect',
      code: 'redirect-limit',
      message: 'RTMP 重定向形成循环',
      nonRetryable: true,
    })
  }
  if (state.count >= maxRedirects) {
    throw new StreamFailureError({
      stage: 'connect',
      code: 'redirect-limit',
      message: 'RTMP 服务器重定向次数过多，请稍后重试',
      nonRetryable: true,
    })
  }
  state.count += 1
  state.visited.add(next.url.canonicalHref)
  return next.url
}

/** Pull one RTMP/RTMPS stream (following bounded pre-media 302 redirects) into an FLV stream. */
export async function pullRtmp(source: RtmpSource, options: PullRtmpOptions): Promise<RtmpPullResult> {
  if (!options.output && !options.createOutput) {
    throw new StreamFailureError({
      stage: 'playback-not-ready',
      code: 'buffer-failed',
      message: 'RTMP 输出流未初始化',
      nonRetryable: true,
    })
  }
  const network = options.network ?? directNetwork
  const resolve = options.resolve ?? dnsResolver
  const signal = network.signal ? AbortSignal.any([options.signal, network.signal]) : options.signal
  signal.throwIfAborted()

  const maxRedirects = resolveRtmpMaxRedirects(options.maxRedirects ?? source.maxRedirects, network.media?.maxRedirects)
  const configuredTimeout = options.connectTimeoutMs ?? network.media?.requestTimeoutMs
  const connectTimeoutMs = configuredTimeout && configuredTimeout > 0 ? configuredTimeout : DEFAULT_CONNECT_TIMEOUT_MS
  const configuredIdle = options.idleTimeoutMs
    ?? (network.media?.stallTimeoutMs && network.media.stallTimeoutMs > 0 ? network.media.stallTimeoutMs : undefined)
    ?? (configuredTimeout && configuredTimeout > 0 ? configuredTimeout : undefined)
  const idleTimeoutMs = configuredIdle !== undefined ? Math.max(0, configuredIdle) : DEFAULT_IDLE_TIMEOUT_MS
  const backpressureTimeoutMs = options.backpressureTimeoutMs !== undefined
    ? Math.max(0, options.backpressureTimeoutMs)
    : (idleTimeoutMs > 0 ? Math.max(idleTimeoutMs, DEFAULT_BACKPRESSURE_TIMEOUT_MIN_MS) : 0)

  const initial = parseRtmpUrl(source.url)
  if (!initial.ok) {
    throw new StreamFailureError({
      stage: 'resolve',
      code: initial.reason === 'bad-scheme' ? 'bad-scheme' : 'invalid-url',
      message: initial.message,
      nonRetryable: true,
    })
  }

  const access = source.mediaAccess ?? mediaEntry(initial.url.href)
  const redirectState = source.redirectState ?? createRtmpRedirectState(initial.url)
  redirectState.visited.add(initial.url.canonicalHref)
  let target = initial.url

  for (let hop = 0; ; hop++) {
    signal.throwIfAborted()
    const socket = await connectRtmpTransport(target, hop, access, network, resolve, connectTimeoutMs, signal, options.ca)
    const outcome = await runRtmpSession(socket, target, source, redirectState, maxRedirects, {
      output: options.output,
      createOutput: options.createOutput,
      signal,
      connectTimeoutMs,
      idleTimeoutMs,
      backpressureTimeoutMs,
      ignoreOutputEpipe: Boolean(options.ignoreOutputEpipe),
      onBytes: options.onBytes,
      onPipeWrite: options.onPipeWrite,
      memoryBudget: options.memoryBudget,
    })
    if (outcome.kind === 'ended' || outcome.kind === 'media-hint-relaunch') return outcome

    // Server returned an RTMP 302 redirect before media started; validate, advance state, and notify caller so reconnects resume on the redirected edge.
    target = applyRtmpRedirect(redirectState, target, outcome.location, maxRedirects)
    source.onRedirect?.(target.href)
  }
}

type SessionOutcome =
  | { kind: 'ended' }
  | { kind: 'media-hint-relaunch' }
  | { kind: 'redirect'; location: string }

interface ChunkStreamState {
  csid: number
  lastFmt: number
  timestamp: number
  timestampDelta: number
  hasExtendedTimestamp: boolean
  messageLength: number
  messageTypeId: number
  messageStreamId: number
  receivedBytes: number
  owned: OwnedBuffer | null
}

export interface RtmpMessage {
  csid: number
  timestamp: number
  messageTypeId: number
  messageStreamId: number
  payload: Buffer
}

interface PendingAggregate {
  owned: OwnedBuffer
  payload: Buffer
  offset: number
  baseOffset: number | null
  timestamp: number
  emittedTags: number
}

/** Incremental byte queue with backing-store memory accounting and zero subarray retention leaks. */
export class ByteQueue {
  private readonly chunks: OwnedBuffer[] = []
  private offset = 0
  private total = 0

  constructor(readonly budget: SessionMemoryBudget = new SessionMemoryBudget()) {}

  get length(): number {
    return this.total
  }

  push(chunk: Buffer): void {
    if (!chunk.length) return
    if (
      this.chunks.length > 0
      && !this.budget.hasBacking(chunk.buffer)
      && this.budget.currentBytes + chunk.buffer.byteLength > this.budget.maxBytes
      && this.total > 0
      && this.budget.currentBytes + this.total <= this.budget.maxBytes
    ) {
      this.compact()
    }
    const owned = this.budget.retain(chunk)
    this.chunks.push(owned)
    this.total += chunk.length
    // Compact many tiny incoming slices so old TCP receive slabs are not pinned in memory.
    if (this.chunks.length >= 256 && this.budget.currentBytes + this.total <= this.budget.maxBytes) {
      this.compact()
    }
  }

  pushOwned(owned: OwnedBuffer): void {
    if (!owned.buffer.length) {
      owned.release()
      return
    }
    this.chunks.push(owned)
    this.total += owned.buffer.length
    if (this.chunks.length >= 256 && this.budget.currentBytes + this.total <= this.budget.maxBytes) {
      this.compact()
    }
  }

  shiftOwned(): OwnedBuffer | undefined {
    const head = this.chunks[0]
    if (!head) return undefined
    if (this.offset === 0) {
      this.chunks.shift()
      this.total -= head.buffer.length
      return head
    }
    const remaining = head.buffer.length - this.offset
    // Allocate BEFORE removing head so an out-of-budget throw leaves head tracked for clear().
    const copy = this.budget.allocate(remaining)
    head.buffer.copy(copy.buffer, 0, this.offset)
    this.chunks.shift()
    head.release()
    this.offset = 0
    this.total -= remaining
    return copy
  }

  compact(): void {
    if (this.chunks.length <= 1) return
    const out = this.budget.allocate(this.total)
    let written = 0
    for (let i = 0; i < this.chunks.length; i++) {
      const chunk = this.chunks[i]!.buffer
      const start = i === 0 ? this.offset : 0
      chunk.copy(out.buffer, written, start)
      written += chunk.length - start
    }
    for (const old of this.chunks) old.release()
    this.chunks.length = 0
    this.chunks.push(out)
    this.offset = 0
  }

  peekByte(index: number): number {
    if (index < 0 || index >= this.total) throw new RangeError('ByteQueue peek out of range')
    let remaining = index
    let chunkOffset = this.offset
    for (let i = 0; i < this.chunks.length; i++) {
      const chunk = this.chunks[i]!.buffer
      const available = chunk.length - chunkOffset
      if (remaining < available) return chunk[chunkOffset + remaining]!
      remaining -= available
      chunkOffset = 0
    }
    throw new RangeError('ByteQueue peek out of range')
  }

  /** Copy `count` bytes directly into `target` without intermediate allocations, releasing chunks only when shifted. */
  copyOut(target: Buffer, targetOffset: number, count: number): void {
    if (count === 0) return
    if (count < 0 || count > this.total) throw new RangeError('ByteQueue copyOut out of range')
    let written = 0
    while (written < count) {
      const head = this.chunks[0]!
      const available = head.buffer.length - this.offset
      const takeLen = Math.min(count - written, available)
      head.buffer.copy(target, targetOffset + written, this.offset, this.offset + takeLen)
      written += takeLen
      this.offset += takeLen
      this.total -= takeLen
      if (this.offset === head.buffer.length) {
        this.chunks.shift()
        this.offset = 0
        head.release()
      }
    }
  }

  takeCopy(count: number): OwnedBuffer {
    if (count < 0 || count > this.total) throw new RangeError('ByteQueue takeCopy out of range')
    const out = this.budget.allocate(count)
    this.copyOut(out.buffer, 0, count)
    return out
  }

  clear(): void {
    for (const item of this.chunks) item.release()
    this.chunks.length = 0
    this.offset = 0
    this.total = 0
  }
}

/**
 * Stateful RTMP 1.0 chunk stream demultiplexer with backing-store session memory budget
 * and pause-on-backpressure support.
 */
export class RtmpChunkParser {
  readonly budget: SessionMemoryBudget
  private readonly queue: ByteQueue
  private readonly streams = new Map<number, ChunkStreamState>()
  private readonly headerScratch = Buffer.allocUnsafeSlow(18)
  private chunkSize = DEFAULT_CHUNK_SIZE
  private activeStream: ChunkStreamState | null = null
  private activeChunkRemaining = 0

  constructor(budgetOrMaxBytes: SessionMemoryBudget | number = MAX_SESSION_BUFFER_BYTES) {
    this.budget = budgetOrMaxBytes instanceof SessionMemoryBudget
      ? budgetOrMaxBytes
      : new SessionMemoryBudget(budgetOrMaxBytes)
    this.queue = new ByteQueue(this.budget)
  }

  get bufferedBytes(): number {
    return this.budget.currentBytes
  }

  setChunkSize(next: number): void {
    const masked = next & 0x7fffffff
    if (!Number.isSafeInteger(masked) || masked < 1 || masked > MAX_RTMP_MESSAGE_BYTES) {
      throw new StreamFailureError({ stage: 'connect', code: 'rtmp-protocol-error', message: 'RTMP 分块大小无效', nonRetryable: true })
    }
    this.chunkSize = masked
  }

  abortStream(csid: number): void {
    const state = this.streams.get(csid)
    if (!state) return
    this.releaseStreamParts(state)
    if (this.activeStream === state) {
      this.activeStream = null
      this.activeChunkRemaining = 0
    }
  }

  push(data: Buffer): void {
    this.queue.push(data)
  }

  drainFrom(other: ByteQueue): void {
    for (;;) {
      const next = other.shiftOwned()
      if (!next) break
      this.queue.pushOwned(next)
    }
  }

  clear(): void {
    this.queue.clear()
    for (const state of this.streams.values()) {
      this.releaseStreamParts(state)
    }
    this.streams.clear()
    this.activeStream = null
    this.activeChunkRemaining = 0
  }

  feed(
    data: Buffer,
    onMessage: (message: RtmpMessage, takeOwnership: () => OwnedBuffer | null) => void,
    shouldPause?: () => boolean,
  ): void {
    this.push(data)
    this.pump(onMessage, shouldPause)
  }

  pump(
    onMessage: (message: RtmpMessage, takeOwnership: () => OwnedBuffer | null) => void,
    shouldPause?: () => boolean,
  ): void {
    while (!shouldPause?.()) {
      if (this.activeStream) {
        if (this.queue.length === 0) return
        const takeLen = Math.min(this.activeChunkRemaining, this.queue.length)
        this.appendFromQueue(this.activeStream, takeLen)
        this.activeChunkRemaining -= takeLen
        if (this.activeChunkRemaining > 0) return

        const finished = this.activeStream
        this.activeStream = null
        if (finished.receivedBytes >= finished.messageLength) {
          const owned = finished.owned
          const messageLength = finished.messageLength
          finished.owned = null
          finished.receivedBytes = 0
          let transferred = false
          const payload = owned
            ? (owned.buffer.length === messageLength ? owned.buffer : owned.buffer.subarray(0, messageLength))
            : Buffer.alloc(0)
          const takeOwnership = (): OwnedBuffer | null => {
            if (!owned || transferred) return null
            transferred = true
            return owned
          }
          try {
            onMessage({
              csid: finished.csid,
              timestamp: finished.timestamp,
              messageTypeId: finished.messageTypeId,
              messageStreamId: finished.messageStreamId,
              payload,
            }, takeOwnership)
          } finally {
            if (!transferred) owned?.release()
          }
        }
        continue
      }

      if (this.queue.length < 1) return
      const b0 = this.queue.peekByte(0)
      const fmt = (b0 >> 6) & 0x03
      const csidField = b0 & 0x3f
      const basicLen = csidField === 0 ? 2 : csidField === 1 ? 3 : 1
      const msgHdrLen = fmt === 0 ? 11 : fmt === 1 ? 7 : fmt === 2 ? 3 : 0
      if (this.queue.length < basicLen + msgHdrLen) return

      const csid = csidField === 0
        ? 64 + this.queue.peekByte(1)
        : csidField === 1
          ? 64 + this.queue.peekByte(1) + this.queue.peekByte(2) * 256
          : csidField

      const existing = this.streams.get(csid)
      if (fmt !== 0 && !existing) {
        throw new StreamFailureError({ stage: 'connect', code: 'rtmp-protocol-error', message: 'RTMP 缺少初始分块头', nonRetryable: true })
      }
      if (!existing && this.streams.size >= MAX_CHUNK_STREAMS) {
        throw new StreamFailureError({ stage: 'connect', code: 'rtmp-protocol-error', message: 'RTMP 分块通道数量超过上限', nonRetryable: true })
      }

      let hasExtTs = false
      if (fmt === 0 || fmt === 1 || fmt === 2) {
        const ts24 = (this.queue.peekByte(basicLen) << 16)
          | (this.queue.peekByte(basicLen + 1) << 8)
          | this.queue.peekByte(basicLen + 2)
        hasExtTs = ts24 === 0xffffff
      } else {
        hasExtTs = existing!.hasExtendedTimestamp
      }

      const headerLen = basicLen + msgHdrLen + (hasExtTs ? 4 : 0)
      if (this.queue.length < headerLen) return

      this.queue.copyOut(this.headerScratch, 0, headerLen)
      const header = this.headerScratch
      let state = existing
      if (!state) {
        state = {
          csid,
          lastFmt: 0,
          timestamp: 0,
          timestampDelta: 0,
          hasExtendedTimestamp: false,
          messageLength: 0,
          messageTypeId: 0,
          messageStreamId: 0,
          receivedBytes: 0,
          owned: null,
        }
        this.streams.set(csid, state)
      }

      const h = basicLen
      if (fmt === 0) {
        const rawTs = (header[h]! << 16) | (header[h + 1]! << 8) | header[h + 2]!
        const length = (header[h + 3]! << 16) | (header[h + 4]! << 8) | header[h + 5]!
        const typeId = header[h + 6]!
        const streamId = header.readUInt32LE(h + 7)
        const ts = (hasExtTs ? header.readUInt32BE(h + 11) : rawTs) >>> 0
        state.lastFmt = 0
        state.timestamp = ts
        // Adobe RTMP 1.0 §5.3.1.2.4: a subsequent fmt=3 starting a new message inherits fmt=0's timestamp as delta.
        state.timestampDelta = ts
        state.hasExtendedTimestamp = hasExtTs
        state.messageLength = length
        state.messageTypeId = typeId
        state.messageStreamId = streamId
        this.releaseStreamParts(state)
      } else if (fmt === 1) {
        const rawDelta = (header[h]! << 16) | (header[h + 1]! << 8) | header[h + 2]!
        const length = (header[h + 3]! << 16) | (header[h + 4]! << 8) | header[h + 5]!
        const typeId = header[h + 6]!
        const delta = (hasExtTs ? header.readUInt32BE(h + 7) : rawDelta) >>> 0
        state.lastFmt = 1
        state.timestampDelta = delta
        state.timestamp = (state.timestamp + state.timestampDelta) >>> 0
        state.hasExtendedTimestamp = hasExtTs
        state.messageLength = length
        state.messageTypeId = typeId
        this.releaseStreamParts(state)
      } else if (fmt === 2) {
        const rawDelta = (header[h]! << 16) | (header[h + 1]! << 8) | header[h + 2]!
        const delta = (hasExtTs ? header.readUInt32BE(h + 3) : rawDelta) >>> 0
        state.lastFmt = 2
        state.timestampDelta = delta
        state.timestamp = (state.timestamp + state.timestampDelta) >>> 0
        state.hasExtendedTimestamp = hasExtTs
        this.releaseStreamParts(state)
      } else {
        // fmt === 3: either continues an incomplete message or starts a new message advancing by delta.
        const extTs = hasExtTs ? header.readUInt32BE(h) : undefined
        if (state.receivedBytes === 0) {
          if (hasExtTs && extTs !== undefined) {
            state.timestampDelta = extTs >>> 0
          }
          state.timestamp = (state.timestamp + state.timestampDelta) >>> 0
        }
      }

      if (
        (state.messageTypeId === MSG_AMF0_COMMAND
          || state.messageTypeId === MSG_AMF3_COMMAND
          || state.messageTypeId === MSG_AMF0_DATA
          || state.messageTypeId === MSG_AMF3_DATA)
        && state.messageLength > MAX_AMF_PAYLOAD_BYTES
      ) {
        throw new StreamFailureError({
          stage: 'connect',
          code: 'rtmp-protocol-error',
          message: 'RTMP 控制或元数据消息长度超过安全上限',
          nonRetryable: true,
        })
      }
      if (state.messageLength > MAX_RTMP_MESSAGE_BYTES) {
        throw new StreamFailureError({
          stage: 'connect',
          code: 'rtmp-protocol-error',
          message: 'RTMP 消息长度超过安全上限',
          nonRetryable: true,
        })
      }
      if (state.messageLength === 0) {
        onMessage({
          csid: state.csid,
          timestamp: state.timestamp,
          messageTypeId: state.messageTypeId,
          messageStreamId: state.messageStreamId,
          payload: Buffer.alloc(0),
        }, () => null)
        continue
      }

      const remaining = state.messageLength - state.receivedBytes
      this.activeStream = state
      this.activeChunkRemaining = Math.min(this.chunkSize, remaining)
    }
  }

  private appendFromQueue(state: ChunkStreamState, takeLen: number): void {
    if (takeLen <= 0) return
    const needed = state.receivedBytes + takeLen
    if (!state.owned || needed > state.owned.buffer.length) {
      const currentCap = state.owned?.buffer.length ?? 0
      const initialCap = Math.min(state.messageLength, Math.max(takeLen, 256))
      const nextCap = Math.min(state.messageLength, Math.max(needed, currentCap === 0 ? initialCap : currentCap * 2))
      // Reserve full nextCap BEFORE allocating, then swap and release old backing store.
      const nextOwned = this.budget.allocate(nextCap)
      if (state.owned && state.receivedBytes > 0) {
        state.owned.buffer.copy(nextOwned.buffer, 0, 0, state.receivedBytes)
      }
      const previous = state.owned
      state.owned = nextOwned
      previous?.release()
    }
    this.queue.copyOut(state.owned.buffer, state.receivedBytes, takeLen)
    state.receivedBytes = needed
  }

  private releaseStreamParts(state: ChunkStreamState): void {
    if (state.owned) {
      state.owned.release()
      state.owned = null
    }
    state.receivedBytes = 0
  }
}

/** Build an RTMP chunk sequence (fmt=0 followed by fmt=3 continuations if payload > chunkSize). */
export function buildRtmpChunks(
  csid: number,
  timestamp: number,
  messageTypeId: number,
  messageStreamId: number,
  payload: Buffer,
  chunkSize = OUTGOING_CHUNK_SIZE,
): Buffer {
  const basic0 = encodeBasicHeader(0, csid)
  const basic3 = encodeBasicHeader(3, csid)
  const ts = timestamp >>> 0
  const useExtTs = ts >= 0xffffff
  const msgHeader = Buffer.allocUnsafe(11 + (useExtTs ? 4 : 0))
  const ts24 = useExtTs ? 0xffffff : ts
  msgHeader[0] = (ts24 >>> 16) & 0xff
  msgHeader[1] = (ts24 >>> 8) & 0xff
  msgHeader[2] = ts24 & 0xff
  msgHeader[3] = (payload.length >>> 16) & 0xff
  msgHeader[4] = (payload.length >>> 8) & 0xff
  msgHeader[5] = payload.length & 0xff
  msgHeader[6] = messageTypeId & 0xff
  msgHeader.writeUInt32LE(messageStreamId >>> 0, 7)
  if (useExtTs) msgHeader.writeUInt32BE(ts, 11)

  if (payload.length <= chunkSize) {
    return Buffer.concat([basic0, msgHeader, payload])
  }
  const extTail = useExtTs ? msgHeader.subarray(11, 15) : Buffer.alloc(0)
  const parts: Buffer[] = [basic0, msgHeader, payload.subarray(0, chunkSize)]
  for (let offset = chunkSize; offset < payload.length; offset += chunkSize) {
    parts.push(basic3)
    if (useExtTs) parts.push(extTail)
    parts.push(payload.subarray(offset, Math.min(payload.length, offset + chunkSize)))
  }
  return Buffer.concat(parts)
}

function encodeBasicHeader(fmt: number, csid: number): Buffer {
  const fmtBits = (fmt & 0x03) << 6
  if (csid >= 2 && csid <= 63) return Buffer.from([fmtBits | csid])
  if (csid <= 319) return Buffer.from([fmtBits, csid - 64])
  const adjusted = csid - 64
  return Buffer.from([fmtBits | 1, adjusted & 0xff, (adjusted >> 8) & 0xff])
}

/** Strip leading AMF0 `"@setDataFrame"` wrapper so FLV script tags begin with `"onMetaData"`. */
export function stripSetDataFrame(payload: Buffer): Buffer {
  if (payload.length > SET_DATA_FRAME_PREFIX.length
    && payload.subarray(0, SET_DATA_FRAME_PREFIX.length).equals(SET_DATA_FRAME_PREFIX)) {
    return payload.subarray(SET_DATA_FRAME_PREFIX.length)
  }
  return payload
}

/** Detect whether an FLV / Enhanced-RTMP video tag carries HEVC (`hvc1` or legacy codecId 12). */
export function detectFlvVideoCodec(payload: Buffer): 'hevc' | 'other' {
  if (payload.length < 1) return 'other'
  const first = payload[0]!
  if ((first & 0x80) !== 0) {
    // Enhanced RTMP ExVideoTagHeader: bytes 1..4 carry the 4-byte FourCC.
    if (
      payload.length >= 5
      && payload[1] === 0x68 // 'h'
      && payload[2] === 0x76 // 'v'
      && payload[3] === 0x63 // 'c'
      && payload[4] === 0x31 // '1'
    ) {
      return 'hevc'
    }
    return 'other'
  }
  return (first & 0x0f) === 12 ? 'hevc' : 'other'
}

/** Detect FLV/Enhanced-RTMP codec configuration headers that must retain timestamp 0 initially. */
export function isSequenceHeaderTag(tagType: number, payload: Buffer): boolean {
  if (tagType === MSG_AMF0_DATA) return true
  if (payload.length < 2) return false
  const first = payload[0]!
  if (tagType === MSG_VIDEO) {
    if ((first & 0x80) !== 0) {
      const packetType = first & 0x0f
      // VideoPacketType.SequenceStart (0) is codec config; Metadata (4) is HDR/colorInfo metadata, not a sequence header.
      return packetType === 0
    }
    const codecId = first & 0x0f
    return (codecId === 7 || codecId === 12 || codecId === 13) && payload[1] === 0
  }
  if (tagType === MSG_AUDIO) {
    const soundFormat = (first >> 4) & 0x0f
    if (soundFormat === 10) return payload[1] === 0
    if (soundFormat === 9) return (first & 0x0f) === 0
  }
  return false
}

/** Detect FLV/Enhanced-RTMP non-config video keyframes for GOP-aligned pre-audio trimming. */
function isVideoKeyframeTag(payload: Buffer): boolean {
  if (payload.length < 2) return false
  const first = payload[0]!
  if ((first & 0x80) !== 0) {
    // Enhanced RTMP ExVideoTagHeader: bits 6..4 = FrameType (1 = Keyframe), bits 3..0 = PacketType (0 = SequenceStart).
    return ((first >> 4) & 0x07) === 1 && (first & 0x0f) !== 0
  }
  const frameType = (first >> 4) & 0x0f
  const codecId = first & 0x0f
  if (frameType !== 1) return false
  if ((codecId === 7 || codecId === 12 || codecId === 13) && payload[1] === 0) return false
  return true
}

function writeFlvTagTimestamp(tagBuf: Buffer, timestamp: number): void {
  const ts = timestamp >>> 0
  tagBuf[4] = (ts >>> 16) & 0xff
  tagBuf[5] = (ts >>> 8) & 0xff
  tagBuf[6] = ts & 0xff
  tagBuf[7] = (ts >>> 24) & 0xff
}

export function formatFlvHeader(hasAudio: boolean, hasVideo: boolean): Buffer {
  const flags = (hasAudio ? 0x04 : 0) | (hasVideo ? 0x01 : 0)
  return Buffer.from([0x46, 0x4c, 0x56, 0x01, flags || 0x05, 0x00, 0x00, 0x00, 0x09, 0x00, 0x00, 0x00, 0x00])
}

export function formatFlvTag(tagType: number, timestamp: number, payload: Buffer): Buffer {
  const size = payload.length
  if (size > 0xffffff) {
    throw new StreamFailureError({ stage: 'connect', code: 'rtmp-protocol-error', message: 'FLV 标签长度超过上限', nonRetryable: true })
  }
  const out = Buffer.allocUnsafeSlow(11 + size + 4)
  writeFlvTagInto(out, tagType, timestamp, payload)
  return out
}

function writeFlvTagInto(out: Buffer, tagType: number, timestamp: number, payload: Buffer): void {
  const size = payload.length
  const ts = timestamp >>> 0
  out[0] = tagType & 0xff
  out[1] = (size >>> 16) & 0xff
  out[2] = (size >>> 8) & 0xff
  out[3] = size & 0xff
  out[4] = (ts >>> 16) & 0xff
  out[5] = (ts >>> 8) & 0xff
  out[6] = ts & 0xff
  out[7] = (ts >>> 24) & 0xff
  out[8] = 0
  out[9] = 0
  out[10] = 0
  payload.copy(out, 11)
  out.writeUInt32BE(11 + size, 11 + size)
}

function isEpipeLike(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === 'EPIPE' || code === 'ERR_STREAM_DESTROYED' || code === 'ERR_STREAM_WRITE_AFTER_END'
}

function classifyOutputError(error: unknown): StreamFailureError {
  if (error instanceof StreamFailureError) return error
  const detail = classifyNetworkFailure(error, 'playback-not-ready').detail
  return new StreamFailureError({
    stage: 'playback-not-ready',
    code: 'buffer-failed',
    message: 'RTMP 输出缓冲写入失败',
    ...(detail ? { detail } : {}),
  })
}

function runRtmpSession(
  socket: Socket,
  target: ParsedRtmpUrl,
  source: RtmpSource,
  redirectState: RtmpRedirectState,
  maxRedirects: number,
  options: {
    output?: Writable
    createOutput?: (info: RtmpMediaInfo) => Writable
    signal: AbortSignal
    connectTimeoutMs: number
    idleTimeoutMs: number
    backpressureTimeoutMs: number
    ignoreOutputEpipe: boolean
    onBytes?: (bytes: number) => void
    onPipeWrite?: (bytes: number) => void
    memoryBudget?: SessionMemoryBudget
  },
): Promise<SessionOutcome> {
  return new Promise<SessionOutcome>((resolve, reject) => {
    const budget = options.memoryBudget ?? new SessionMemoryBudget()
    const parser = new RtmpChunkParser(budget)
    const handshakeQueue = new ByteQueue(budget)
    let phase: 'handshake-s0s1' | 'handshake-s2' | 'connecting' | 'creating' | 'playing' = 'handshake-s0s1'
    let settled = false
    let ending = false
    let pendingSuccessOutcome: SessionOutcome | null = null
    let outChunkSize = DEFAULT_CHUNK_SIZE
    let serverWindowAckSize = 0
    let receivedBytes = 0
    let lastAckBytes = 0
    let streamId = 0
    let emittedMedia = false
    let emittedNonConfigMedia = false
    let headerWritten = false
    interface PendingTagEntry {
      owned: OwnedBuffer
      tagType: number
      rawTs: number
      isConfig: boolean
      isKeyframe: boolean
    }
    let sawAudio = false
    let sawAudioMedia = false
    let sawVideo = false
    let detectedVideoCodec: 'hevc' | 'other' | undefined
    let flushedHasAudio = false
    let flushedHasVideo = false
    let flushedVideoCodec: 'hevc' | 'other' | undefined
    let expectedVideoLeadinBytes = 0
    let expectedAudioLeadinBytes = 0
    let waitingExpectedAudio = Boolean(source.expectAudio)
    let expectedAudioWaitExhausted = false
    let timestampRebase: number | null = null
    let lastMediaTs = 0
    let videoSeqHeader: OwnedBuffer | null = null
    let audioSeqHeader: OwnedBuffer | null = null
    let pendingTags: PendingTagEntry[] = []
    let pendingBytes = 0
    let deferredTag: OwnedBuffer | null = null
    let pendingAggregate: PendingAggregate | null = null
    let activeOutput: Writable | null = null
    let outputAttached = false
    let outputClosed = false
    let outputErrorDetachScheduled = false
    let inFlightWrites = 0
    let flushTimer: ReturnType<typeof setTimeout> | undefined
    let handshakeTimer: ReturnType<typeof setTimeout> | undefined
    let idleTimer: ReturnType<typeof setTimeout> | undefined
    let backpressureTimer: ReturnType<typeof setTimeout> | undefined
    let endingDrainTimer: ReturnType<typeof setTimeout> | undefined
    let aggregateTimer: ReturnType<typeof setImmediate> | undefined
    let waitingDrain = false
    let socketEnded = false

    const isStopping = () => settled || ending

    const clearIdleTimer = () => {
      if (idleTimer !== undefined) { clearTimeout(idleTimer); idleTimer = undefined }
    }

    const clearBackpressureTimer = () => {
      if (backpressureTimer !== undefined) { clearTimeout(backpressureTimer); backpressureTimer = undefined }
    }

    const clearTimers = () => {
      if (flushTimer !== undefined) { clearTimeout(flushTimer); flushTimer = undefined }
      if (handshakeTimer !== undefined) { clearTimeout(handshakeTimer); handshakeTimer = undefined }
      clearIdleTimer()
      clearBackpressureTimer()
      if (endingDrainTimer !== undefined) { clearTimeout(endingDrainTimer); endingDrainTimer = undefined }
      if (aggregateTimer !== undefined) { clearImmediate(aggregateTimer); aggregateTimer = undefined }
    }

    const armIdleTimer = () => {
      clearIdleTimer()
      if (isStopping() || phase !== 'playing' || waitingDrain || aggregateTimer !== undefined || options.idleTimeoutMs <= 0) return
      idleTimer = setTimeout(() => {
        fail(new StreamFailureError({ stage: 'connect', code: 'connection-timeout', message: 'RTMP 数据连接超时' }))
      }, options.idleTimeoutMs)
    }

    const armBackpressureTimer = () => {
      clearBackpressureTimer()
      if (isStopping() || !waitingDrain || options.backpressureTimeoutMs <= 0) return
      backpressureTimer = setTimeout(() => {
        fail(new StreamFailureError({ stage: 'stall', code: 'upstream-stalled', message: 'RTMP 缓冲输出阻塞超时' }))
      }, options.backpressureTimeoutMs)
    }

    const releasePendingBuffers = () => {
      handshakeQueue.clear()
      parser.clear()
      if (pendingAggregate) {
        pendingAggregate.owned.release()
        pendingAggregate = null
      }
      for (const entry of pendingTags) entry.owned.release()
      pendingTags = []
      pendingBytes = 0
      if (deferredTag) {
        deferredTag.release()
        deferredTag = null
      }
      if (videoSeqHeader) {
        videoSeqHeader.release()
        videoSeqHeader = null
      }
      if (audioSeqHeader) {
        audioSeqHeader.release()
        audioSeqHeader = null
      }
    }

    const detachSocket = (gracefulEnd: boolean) => {
      socket.removeListener('data', onData)
      socket.removeListener('error', onSocketError)
      socket.removeListener('close', onSocketClose)
      socket.removeListener('end', onSocketEnd)
      if (gracefulEnd && !socket.destroyed) {
        if (socket.listenerCount('error') === 0) socket.on('error', () => {})
        socket.end()
        const forceClose = setTimeout(() => safeDestroySocket(socket), 50)
        forceClose.unref?.()
      } else {
        safeDestroySocket(socket)
      }
    }

    const isOutputClosed = (output: Writable): boolean => outputClosed || output.closed

    const scheduleOutputErrorDetach = () => {
      if (!activeOutput || !outputAttached || outputErrorDetachScheduled) return
      // Never detach while writes are in flight OR while an async destroy has not emitted `close` yet.
      if (inFlightWrites > 0 || (activeOutput.destroyed && !isOutputClosed(activeOutput))) return
      outputErrorDetachScheduled = true
      const output = activeOutput
      const detach = setImmediate(() => {
        outputErrorDetachScheduled = false
        if (inFlightWrites === 0 && (!output.destroyed || isOutputClosed(output))) {
          output.removeListener('error', onOutputError)
          output.removeListener('close', onOutputClosed)
          outputAttached = false
        }
      })
      detach.unref?.()
    }

    const cleanupOnSettle = (gracefulSocketEnd: boolean) => {
      clearTimers()
      releasePendingBuffers()
      options.signal.removeEventListener('abort', onAbort)
      if (activeOutput) {
        // Keep `onOutputError` / `onOutputClose` attached until in-flight writes settle + next setImmediate
        // so Node's post-callback `'error'` emission never becomes an unhandled exception.
        activeOutput.removeListener('drain', onDrain)
      }
      detachSocket(gracefulSocketEnd)
      scheduleOutputErrorDetach()
    }

    const finalizeSuccess = (outcome: SessionOutcome) => {
      if (settled) return
      settled = true
      ending = true
      pendingSuccessOutcome = null
      cleanupOnSettle(outcome.kind === 'ended' || outcome.kind === 'media-hint-relaunch')
      resolve(outcome)
    }

    const fail = (error: unknown) => {
      if (settled) return
      settled = true
      ending = true
      pendingSuccessOutcome = null
      cleanupOnSettle(false)
      reject(error)
    }

    const shouldIgnoreOutputEpipe = (err: unknown): boolean => (
      options.ignoreOutputEpipe && headerWritten && isEpipeLike(err)
    )

    const onOutputError = (err: unknown) => {
      if (settled) return
      if (shouldIgnoreOutputEpipe(err)) {
        finalizeSuccess(pendingSuccessOutcome ?? { kind: 'ended' })
        return
      }
      fail(classifyOutputError(err))
    }

    const onOutputClosed = () => {
      outputClosed = true
      if (settled) {
        scheduleOutputErrorDetach()
        return
      }
      if (ending && pendingSuccessOutcome) {
        if (inFlightWrites === 0 || options.ignoreOutputEpipe) {
          finalizeSuccess(pendingSuccessOutcome)
        } else {
          fail(new StreamFailureError({ stage: 'playback-not-ready', code: 'buffer-failed', message: 'RTMP 输出缓冲在写入完成前已关闭' }))
        }
        return
      }
      if (options.ignoreOutputEpipe && headerWritten) {
        finalizeSuccess({ kind: 'ended' })
      } else {
        fail(new StreamFailureError({ stage: 'playback-not-ready', code: 'buffer-failed', message: 'RTMP 输出缓冲已关闭' }))
      }
    }

    const attachOutput = (output: Writable) => {
      activeOutput = output
      if (outputAttached) return
      outputAttached = true
      output.on('drain', onDrain)
      output.on('close', onOutputClosed)
      output.on('error', onOutputError)
    }

    const succeed = (outcome: SessionOutcome) => {
      if (isStopping()) return
      if ((outcome.kind === 'ended' || outcome.kind === 'media-hint-relaunch') && !headerWritten) {
        try {
          flushPendingTags()
        } catch (error) {
          fail(error)
          return
        }
      }
      if (settled) return
      ending = true
      clearTimers()
      releasePendingBuffers()
      if (activeOutput) activeOutput.removeListener('drain', onDrain)
      detachSocket(outcome.kind === 'ended' || outcome.kind === 'media-hint-relaunch')

      if ((outcome.kind === 'ended' || outcome.kind === 'media-hint-relaunch') && activeOutput && inFlightWrites > 0) {
        pendingSuccessOutcome = outcome
        const drainTimeoutMs = Math.max(options.idleTimeoutMs || 0, ENDING_DRAIN_MIN_TIMEOUT_MS)
        endingDrainTimer = setTimeout(() => {
          fail(new StreamFailureError({ stage: 'stall', code: 'upstream-stalled', message: 'RTMP 收尾数据写入超时' }))
        }, drainTimeoutMs)
        return
      }
      finalizeSuccess(outcome)
    }

    const sendRaw = (data: Buffer) => {
      if (isStopping() || socket.destroyed) return
      if (socket.writableLength + data.length > MAX_SOCKET_WRITE_QUEUE_BYTES) {
        fail(new StreamFailureError({ stage: 'connect', code: 'rtmp-protocol-error', message: 'RTMP 控制写队列超过安全上限', nonRetryable: true }))
        return
      }
      const owned = budget.allocate(data.length)
      data.copy(owned.buffer)
      socket.write(owned.buffer, () => { owned.release() })
    }

    const sendRtmpMessage = (csid: number, typeId: number, msid: number, payload: Buffer, timestamp = 0) => {
      if (isStopping()) return
      sendRaw(buildRtmpChunks(csid, timestamp, typeId, msid, payload, outChunkSize))
    }

    const writeOutput = (owned: OwnedBuffer) => {
      if (isStopping() || !activeOutput || activeOutput.destroyed || activeOutput.writableEnded) {
        owned.release()
        return
      }
      const output = activeOutput
      const byteLength = owned.buffer.length
      inFlightWrites += 1
      options.onPipeWrite?.(byteLength)
      let ok = true
      try {
        ok = output.write(owned.buffer, err => {
          inFlightWrites = Math.max(0, inFlightWrites - 1)
          owned.release()
          if (err) {
            if (shouldIgnoreOutputEpipe(err)) {
              if (!settled) finalizeSuccess(pendingSuccessOutcome ?? { kind: 'ended' })
            } else {
              fail(classifyOutputError(err))
            }
          } else if (ending && !settled && inFlightWrites === 0 && pendingSuccessOutcome) {
            finalizeSuccess(pendingSuccessOutcome)
          }
          if (settled && inFlightWrites === 0) {
            scheduleOutputErrorDetach()
          }
        })
      } catch (error) {
        inFlightWrites = Math.max(0, inFlightWrites - 1)
        owned.release()
        if (shouldIgnoreOutputEpipe(error)) {
          finalizeSuccess(pendingSuccessOutcome ?? { kind: 'ended' })
        } else {
          fail(classifyOutputError(error))
        }
        return
      }
      if (!ok && !waitingDrain && !isStopping()) {
        waitingDrain = true
        socket.pause()
        clearIdleTimer()
        armBackpressureTimer()
      }
    }

    const prunePendingNonConfigVideo = () => {
      const kept: PendingTagEntry[] = []
      let keptBytes = 0
      for (const entry of pendingTags) {
        if (entry.isConfig || entry.tagType !== MSG_VIDEO) {
          kept.push(entry)
          keptBytes += entry.owned.buffer.length
        } else {
          entry.owned.release()
        }
      }
      pendingTags = kept
      pendingBytes = keptBytes
    }

    const removePendingConfigOfType = (type: number): void => {
      let writeIdx = 0
      for (let i = 0; i < pendingTags.length; i++) {
        const entry = pendingTags[i]!
        if (entry.isConfig && entry.tagType === type) {
          pendingBytes -= entry.owned.buffer.length
          entry.owned.release()
        } else {
          pendingTags[writeIdx++] = entry
        }
      }
      pendingTags.length = writeIdx
    }

    const prepareAlignedPendingForAudio = (anchorAudioRawTs?: number) => {
      const firstAudioTs = anchorAudioRawTs !== undefined
        ? (anchorAudioRawTs >>> 0)
        : pendingTags.find(entry => entry.tagType === MSG_AUDIO && !entry.isConfig)?.rawTs
      if (firstAudioTs === undefined) return

      // Keep the latest buffered video keyframe GOP if it starts within 1.5s of the first audio media frame
      // so both video and audio fall well inside FFmpeg's 2s -analyzeduration probe window.
      let lastKfIndex = -1
      for (let i = pendingTags.length - 1; i >= 0; i--) {
        const entry = pendingTags[i]!
        if (entry.tagType === MSG_VIDEO && entry.isKeyframe) {
          lastKfIndex = i
          break
        }
      }
      let anchor = firstAudioTs >>> 0
      let keepVideoFromIndex = pendingTags.length
      if (lastKfIndex !== -1) {
        const kfTs = pendingTags[lastKfIndex]!.rawTs >>> 0
        const gap = ((firstAudioTs >>> 0) - kfTs) >>> 0
        if (gap <= FLV_EXPECTED_AUDIO_RECENT_GOP_MS) {
          anchor = kfTs
          keepVideoFromIndex = lastKfIndex
        }
      }

      const configs: PendingTagEntry[] = []
      const media: PendingTagEntry[] = []
      for (let i = 0; i < pendingTags.length; i++) {
        const entry = pendingTags[i]!
        if (entry.isConfig) {
          writeFlvTagTimestamp(entry.owned.buffer, 0)
          configs.push(entry)
          continue
        }
        if (entry.tagType === MSG_VIDEO && i < keepVideoFromIndex) {
          entry.owned.release()
          continue
        }
        const delta = (entry.rawTs - anchor) >>> 0
        const rebased = delta > 0xf0000000 ? 0 : delta
        writeFlvTagTimestamp(entry.owned.buffer, rebased)
        lastMediaTs = rebased
        media.push(entry)
      }
      // Put metadata + video/audio sequence headers first at ts=0 so FFmpeg discovers both tracks immediately.
      configs.sort((a, b) => {
        const rank = (t: number) => (t === MSG_AMF0_DATA ? 0 : t === MSG_VIDEO ? 1 : 2)
        return rank(a.tagType) - rank(b.tagType)
      })
      pendingTags = [...configs, ...media]
      pendingBytes = pendingTags.reduce((sum, item) => sum + item.owned.buffer.length, 0)
      timestampRebase = anchor
      emittedNonConfigMedia = media.length > 0
    }

    const flushPendingTags = () => {
      if (flushTimer !== undefined) { clearTimeout(flushTimer); flushTimer = undefined }
      if (headerWritten || isStopping() || (!pendingTags.length && !sawAudio && !sawVideo)) return
      if (waitingExpectedAudio && sawAudioMedia) {
        waitingExpectedAudio = false
        prepareAlignedPendingForAudio()
      } else if (waitingExpectedAudio) {
        waitingExpectedAudio = false
        expectedAudioWaitExhausted = true
      }
      headerWritten = true
      // Only advertise audio in the FLV header when actual audio arrived (never lie to FFmpeg when audio is absent).
      const effectiveHasAudio = sawAudio
      const effectiveHasVideo = sawVideo || Boolean(source.expectVideo)
      const effectiveCodec: 'hevc' | 'other' | undefined = detectedVideoCodec ?? (source.videoCodecHint === 'hevc' ? 'hevc' : undefined)
      flushedHasAudio = effectiveHasAudio
      flushedHasVideo = effectiveHasVideo
      flushedVideoCodec = effectiveCodec

      if (!activeOutput) {
        const created = options.createOutput?.({
          hasAudio: effectiveHasAudio,
          hasVideo: effectiveHasVideo,
          ...(effectiveCodec ? { videoCodec: effectiveCodec } : {}),
        })
        if (!created) {
          throw new StreamFailureError({ stage: 'playback-not-ready', code: 'buffer-failed', message: 'RTMP 输出流未就绪' })
        }
        attachOutput(created)
      }

      const header = formatFlvHeader(effectiveHasAudio, effectiveHasVideo)
      const combined = budget.allocate(header.length + pendingBytes)
      header.copy(combined.buffer, 0)
      let cursor = header.length
      for (const entry of pendingTags) {
        entry.owned.buffer.copy(combined.buffer, cursor)
        cursor += entry.owned.buffer.length
        entry.owned.release()
      }
      pendingTags = []
      pendingBytes = 0
      writeOutput(combined)
    }

    const normalizeTimestamp = (tagType: number, rawTs: number, payload: Buffer): number => {
      const ts = rawTs >>> 0
      if (isSequenceHeaderTag(tagType, payload)) {
        return emittedNonConfigMedia ? lastMediaTs : 0
      }
      emittedNonConfigMedia = true
      if (timestampRebase === null) {
        timestampRebase = ts > 10_000 ? ((ts - 1000) >>> 0) : 0
      }
      const normalized = timestampRebase === 0
        ? ts
        : (((ts - timestampRebase) >>> 0) > 0xf0000000 ? 0 : ((ts - timestampRebase) >>> 0))
      lastMediaTs = normalized
      return normalized
    }

    const emitFlvTag = (tagType: number, timestamp: number, payload: Buffer) => {
      if (isStopping()) return
      let body = payload
      if (tagType === MSG_AMF0_DATA) {
        if (body.length > MAX_AMF_PAYLOAD_BYTES) {
          fail(new StreamFailureError({ stage: 'connect', code: 'rtmp-protocol-error', message: 'RTMP 元数据标签超过安全上限', nonRetryable: true }))
          return
        }
        body = stripSetDataFrame(body)
        if (body.length < 4 || body[0] !== 0x02) return
        try {
          decodeAmf0Values(body)
        } catch (error) {
          if (error instanceof Amf0BudgetError) {
            fail(new StreamFailureError({ stage: 'connect', code: 'rtmp-protocol-error', message: 'RTMP 元数据标签超过安全上限', nonRetryable: true }))
          }
          return
        }
      } else if (tagType === MSG_AUDIO || tagType === MSG_VIDEO) {
        if (body.length === 0) return
        if (tagType === MSG_AUDIO && headerWritten && !flushedHasAudio) {
          if (!expectedAudioWaitExhausted) {
            // Video-only startup received delayed audio; relaunch so the next run waits for audio before probing FFmpeg.
            source.onMediaHint?.({ expectAudio: true, relaunch: true })
            succeed({ kind: 'media-hint-relaunch' })
          }
          return
        }
        if (tagType === MSG_VIDEO) {
          const actualCodec = detectFlvVideoCodec(body)
          if (!headerWritten) {
            if (detectedVideoCodec !== actualCodec) {
              detectedVideoCodec = actualCodec
              if ((source.videoCodecHint === 'hevc') !== (actualCodec === 'hevc')) {
                source.onMediaHint?.({ videoCodec: actualCodec === 'hevc' ? 'hevc' : null, relaunch: false })
              }
            }
          } else if (!flushedHasVideo || (flushedVideoCodec === 'hevc') !== (actualCodec === 'hevc')) {
            // Either audio-only startup received late video, or flushed HEVC/AVC codec mismatches actual video.
            source.onMediaHint?.({
              expectVideo: true,
              videoCodec: actualCodec === 'hevc' ? 'hevc' : null,
              relaunch: true,
            })
            succeed({ kind: 'media-hint-relaunch' })
            return
          }
        } else if (source.expectVideo && !sawVideo) {
          expectedVideoLeadinBytes += body.length
          if (expectedVideoLeadinBytes > MAX_EXPECTED_VIDEO_LEADIN_BYTES) {
            fail(new StreamFailureError({
              stage: 'connect',
              code: 'media-format-invalid',
              message: 'RTMP 流在预期视频到达前仅持续发送音频，无法建立视频解码',
              nonRetryable: true,
            }))
            return
          }
        }

        const isSeqHeader = isSequenceHeaderTag(tagType, body)
        if (isSeqHeader) {
          if (body.length > MAX_SEQUENCE_HEADER_BYTES) {
            fail(new StreamFailureError({
              stage: 'connect',
              code: 'rtmp-protocol-error',
              message: 'RTMP 编解码配置头长度超过安全上限',
              nonRetryable: true,
            }))
            return
          }
          if (tagType === MSG_VIDEO) {
            if (emittedNonConfigMedia && videoSeqHeader && !videoSeqHeader.buffer.equals(body)) {
              // Codec configuration changed mid-stream: end cleanly so BufferManager opens a fresh fMP4 init segment.
              succeed({ kind: 'ended' })
              return
            }
            if (!videoSeqHeader) {
              const saved = budget.allocate(body.length)
              body.copy(saved.buffer)
              videoSeqHeader = saved
            }
          } else {
            if (emittedNonConfigMedia && audioSeqHeader && !audioSeqHeader.buffer.equals(body)) {
              succeed({ kind: 'ended' })
              return
            }
            if (!audioSeqHeader) {
              const saved = budget.allocate(body.length)
              body.copy(saved.buffer)
              audioSeqHeader = saved
            }
          }
        }
        if (tagType === MSG_AUDIO) {
          sawAudio = true
          if (!isSeqHeader) sawAudioMedia = true
        }
        if (tagType === MSG_VIDEO) sawVideo = true
        emittedMedia = true
      } else {
        return
      }

      if (body.length > 0xffffff) {
        fail(new StreamFailureError({ stage: 'connect', code: 'rtmp-protocol-error', message: 'FLV 标签长度超过上限', nonRetryable: true }))
        return
      }
      const isConfig = isSequenceHeaderTag(tagType, body)
      const isKeyframe = tagType === MSG_VIDEO && !isConfig && isVideoKeyframeTag(body)
      const tagSize = 11 + body.length + 4
      if (!headerWritten && !sawAudio && !sawVideo && (pendingTags.length >= 8 || pendingBytes + tagSize > 256 * 1024)) {
        return
      }
      // Track video-only lead-in bytes while waiting for expected delayed audio so memory & wait stay strictly bounded.
      if (!headerWritten && waitingExpectedAudio && !sawAudioMedia && tagType === MSG_VIDEO && !isConfig) {
        expectedAudioLeadinBytes += body.length
        if (expectedAudioLeadinBytes > MAX_EXPECTED_AUDIO_LEADIN_BYTES) {
          waitingExpectedAudio = false
          expectedAudioWaitExhausted = true
        } else if (isKeyframe) {
          // Retain only the most recent GOP before audio arrives so pre-audio memory never grows unbounded.
          prunePendingNonConfigVideo()
        }
      }
      const normalizedTs = normalizeTimestamp(tagType, timestamp, body)
      const tag = budget.allocate(tagSize)
      let transferred = false
      try {
        writeFlvTagInto(tag.buffer, tagType, normalizedTs, body)

        if (headerWritten) {
          transferred = true
          if (waitingDrain && !deferredTag) {
            deferredTag = tag
          } else {
            writeOutput(tag)
          }
          return
        }

        // Replace any prior duplicate metadata/sequence-header entry before size checks so pre-header
        // pendingBytes can never exceed FLV_HEADER_BUFFER_MAX_BYTES via repeated config/metadata tags.
        if (isConfig) {
          removePendingConfigOfType(tagType)
        }

        // If this is the first delayed audio media frame arriving during expectAudio hold, align & trim
        // pendingTags BEFORE any 512 KiB flush check so this audio frame participates in timestamp rebasing.
        if (waitingExpectedAudio && sawAudioMedia && tagType === MSG_AUDIO && !isConfig) {
          waitingExpectedAudio = false
          prepareAlignedPendingForAudio(timestamp >>> 0)
          const rebasedAudio = timestampRebase === null || timestampRebase === 0
            ? (timestamp >>> 0)
            : ((((timestamp >>> 0) - timestampRebase) >>> 0) > 0xf0000000 ? 0 : (((timestamp >>> 0) - timestampRebase) >>> 0))
          writeFlvTagTimestamp(tag.buffer, rebasedAudio)
          lastMediaTs = rebasedAudio
          emittedNonConfigMedia = true
        }

        if (waitingExpectedAudio && !sawAudioMedia && pendingBytes + tagSize > FLV_HEADER_BUFFER_MAX_BYTES) {
          // Prune buffered pre-audio video frames rather than flushing prematurely before delayed audio arrives.
          prunePendingNonConfigVideo()
          if (pendingBytes + tagSize > FLV_HEADER_BUFFER_MAX_BYTES) {
            // Strictly enforce the 512 KiB cap across ALL tag types while holding; `finally` releases `tag`.
            return
          }
        }

        if ((!waitingExpectedAudio || sawAudioMedia) && (sawAudio || sawVideo) && pendingBytes + tagSize > FLV_HEADER_BUFFER_MAX_BYTES) {
          // Flush already-buffered (and already-aligned) tags first so pre-header buffer never exceeds 512 KiB.
          flushPendingTags()
          if (isStopping()) return
          transferred = true
          if (waitingDrain) {
            deferredTag = tag
          } else {
            writeOutput(tag)
          }
          return
        }

        pendingTags.push({
          owned: tag,
          tagType,
          rawTs: timestamp >>> 0,
          isConfig,
          isKeyframe,
        })
        transferred = true
        pendingBytes += tagSize
      } finally {
        if (!transferred) tag.release()
      }
      const holdForVideo = Boolean(source.expectVideo && !sawVideo)
      const holdForAudio = waitingExpectedAudio && !sawAudioMedia
      const maxTags = holdForVideo ? FLV_EXPECTED_VIDEO_MAX_TAGS : FLV_HEADER_BUFFER_MAX_TAGS
      const waitMs = holdForAudio
        ? FLV_EXPECTED_AUDIO_WAIT_MS
        : holdForVideo
          ? FLV_EXPECTED_VIDEO_WAIT_MS
          : FLV_HEADER_FLUSH_DELAY_MS
      if (
        (sawAudio && sawVideo && !holdForAudio)
        || (!holdForAudio && (sawAudio || sawVideo) && (pendingTags.length >= maxTags || pendingBytes >= FLV_HEADER_BUFFER_MAX_BYTES))
      ) {
        flushPendingTags()
      } else if (flushTimer === undefined && (sawAudio || sawVideo)) {
        flushTimer = setTimeout(() => {
          flushTimer = undefined
          try {
            flushPendingTags()
          } catch (error) {
            fail(error)
          }
        }, waitMs)
      }
    }

    const pumpAggregate = () => {
      const agg = pendingAggregate
      if (!agg || isStopping() || waitingDrain) return
      const payload = agg.payload
      let sliceTags = 0
      while (!isStopping() && !waitingDrain && agg.offset + 11 <= payload.length) {
        if (sliceTags >= MAX_AGGREGATE_TAGS_PER_SLICE) {
          socket.pause()
          clearIdleTimer()
          aggregateTimer = setImmediate(() => {
            aggregateTimer = undefined
            resumePlaybackPump()
          })
          return
        }
        const subType = payload[agg.offset]!
        const subLen = (payload[agg.offset + 1]! << 16) | (payload[agg.offset + 2]! << 8) | payload[agg.offset + 3]!
        const subTsLower = (payload[agg.offset + 4]! << 16) | (payload[agg.offset + 5]! << 8) | payload[agg.offset + 6]!
        const subTsExt = payload[agg.offset + 7]!
        const subTs = (((subTsExt << 24) >>> 0) | subTsLower) >>> 0
        const dataStart = agg.offset + 11
        const dataEnd = dataStart + subLen
        if (dataEnd + 4 > payload.length) {
          agg.owned.release()
          pendingAggregate = null
          return
        }
        if (subType === MSG_AMF0_DATA && subLen > MAX_AMF_PAYLOAD_BYTES) {
          fail(new StreamFailureError({ stage: 'connect', code: 'rtmp-protocol-error', message: 'RTMP 聚合元数据标签超过安全上限', nonRetryable: true }))
          return
        }
        agg.emittedTags += 1
        if (agg.emittedTags > MAX_AGGREGATE_TOTAL_TAGS) {
          fail(new StreamFailureError({ stage: 'connect', code: 'rtmp-protocol-error', message: 'RTMP 聚合消息子标签数量超过安全上限', nonRetryable: true }))
          return
        }
        if (agg.baseOffset === null) agg.baseOffset = (agg.timestamp - subTs) >>> 0
        const effectiveTs = (subTs + agg.baseOffset) >>> 0
        agg.offset = dataEnd + 4
        sliceTags += 1
        if (subType === MSG_AUDIO || subType === MSG_VIDEO || subType === MSG_AMF0_DATA) {
          emitFlvTag(subType, effectiveTs, payload.subarray(dataStart, dataEnd))
        }
      }
      if (isStopping() || agg.offset + 11 > payload.length) {
        if (pendingAggregate === agg) {
          agg.owned.release()
          pendingAggregate = null
        }
      }
    }

    const handleAggregate = (message: RtmpMessage, takeOwnership: () => OwnedBuffer | null) => {
      if (isStopping()) return
      const owned = takeOwnership() ?? budget.retain(message.payload)
      pendingAggregate = {
        owned,
        payload: message.payload,
        offset: 0,
        baseOffset: null,
        timestamp: message.timestamp,
        emittedTags: 0,
      }
      pumpAggregate()
    }

    const handleRedirect = (location: string) => {
      if (isStopping()) return
      if (headerWritten || emittedMedia) {
        // Validate loop, scheme downgrade, and cross-run redirect cap immediately.
        const nextUrl = applyRtmpRedirect(redirectState, target, location, maxRedirects)
        source.onRedirect?.(nextUrl.href)
        // Never write a second FLV header into an active FFmpeg stdin; let BufferManager open a fresh run.
        succeed({ kind: 'ended' })
        return
      }
      succeed({ kind: 'redirect', location })
    }

    const handleCommand = (payload: Buffer) => {
      if (isStopping()) return
      let args: Amf0Value[]
      try {
        args = decodeAmf0Values(payload)
      } catch (error) {
        if (error instanceof Amf0BudgetError) {
          fail(new StreamFailureError({ stage: 'connect', code: 'rtmp-protocol-error', message: 'RTMP 控制消息超过安全上限', nonRetryable: true }))
          return
        }
        if (phase === 'playing') return
        fail(new StreamFailureError({ stage: 'connect', code: 'rtmp-protocol-error', message: 'RTMP 控制消息解析失败', nonRetryable: true }))
        return
      }
      const command = typeof args[0] === 'string' ? args[0] : ''
      const txId = typeof args[1] === 'number' ? args[1] : 0
      const info = asRecord(args[3]) ?? asRecord(args[2])

      if (command === '_result') {
        if (phase === 'connecting' && txId === 1) {
          phase = 'creating'
          const ackPayload = Buffer.allocUnsafe(4)
          ackPayload.writeUInt32BE(CLIENT_WINDOW_ACK_SIZE, 0)
          sendRtmpMessage(2, MSG_WINDOW_ACK_SIZE, 0, ackPayload)
          sendRtmpMessage(3, MSG_AMF0_COMMAND, 0, encodeAmf0Values(['createStream', 2, null]))
          return
        }
        if (phase === 'creating' && txId === 2) {
          const allocated = typeof args[3] === 'number' && Number.isFinite(args[3]) && args[3] > 0 ? Math.trunc(args[3]) : 1
          streamId = allocated
          phase = 'playing'
          if (handshakeTimer !== undefined) { clearTimeout(handshakeTimer); handshakeTimer = undefined }
          const bufLen = Buffer.allocUnsafe(10)
          bufLen.writeUInt16BE(USER_CTRL_SET_BUFFER_LENGTH, 0)
          bufLen.writeUInt32BE(streamId >>> 0, 2)
          bufLen.writeUInt32BE(3000, 6)
          sendRtmpMessage(2, MSG_USER_CONTROL, 0, bufLen)
          sendRtmpMessage(8, MSG_AMF0_COMMAND, streamId, encodeAmf0Values(['play', 0, null, target.playpath, -2000]))
          armIdleTimer()
          return
        }
      }

      if (command === '_error') {
        const redirect = extractRtmpRedirect(info)
        if (redirect) {
          handleRedirect(redirect)
          return
        }
        const code = typeof info?.code === 'string' ? info.code : ''
        if (TERMINAL_RTMP_NOT_FOUND_CODES.has(code)) {
          fail(new StreamFailureError({ stage: 'resolve', code: 'rtmp-stream-not-found', message: '未找到该 RTMP 直播流或主播尚未开播', nonRetryable: true }))
          return
        }
        if (TERMINAL_RTMP_REJECTED_CODES.has(code)) {
          fail(new StreamFailureError({ stage: 'connect', code: 'rtmp-rejected', message: 'RTMP 服务器拒绝连接，请检查流地址或鉴权参数', nonRetryable: true }))
          return
        }
        fail(new StreamFailureError({ stage: 'connect', code: 'rtmp-rejected', message: 'RTMP 服务器拒绝连接，请检查流地址或鉴权参数' }))
        return
      }

      if (command === 'onStatus') {
        const code = typeof info?.code === 'string' ? info.code : ''
        const level = typeof info?.level === 'string' ? info.level : ''
        const redirect = extractRtmpRedirect(info)
        if (redirect) {
          handleRedirect(redirect)
          return
        }
        if (TERMINAL_RTMP_NOT_FOUND_CODES.has(code)) {
          fail(new StreamFailureError({ stage: 'resolve', code: 'rtmp-stream-not-found', message: '未找到该 RTMP 直播流或主播尚未开播', nonRetryable: true }))
          return
        }
        if (code === 'NetStream.Play.UnpublishNotify' || code === 'NetStream.Play.Stop') {
          if (emittedMedia) succeed({ kind: 'ended' })
          else fail(new StreamFailureError({ stage: 'resolve', code: 'rtmp-stream-not-found', message: '未找到该 RTMP 直播流或主播尚未开播', nonRetryable: true }))
          return
        }
        if (TERMINAL_RTMP_REJECTED_CODES.has(code)) {
          fail(new StreamFailureError({ stage: 'connect', code: 'rtmp-rejected', message: 'RTMP 服务器拒绝播放请求，请检查流地址或鉴权参数', nonRetryable: true }))
          return
        }
        if (level === 'error') {
          fail(new StreamFailureError({ stage: 'connect', code: 'rtmp-rejected', message: 'RTMP 服务器返回播放错误，请稍后重试' }))
        }
      }
    }

    const handleControl = (message: RtmpMessage) => {
      if (isStopping()) return
      const payload = message.payload
      switch (message.messageTypeId) {
        case MSG_SET_CHUNK_SIZE: {
          if (payload.length >= 4) parser.setChunkSize(payload.readUInt32BE(0))
          return
        }
        case MSG_ABORT: {
          if (payload.length >= 4) parser.abortStream(payload.readUInt32BE(0))
          return
        }
        case MSG_WINDOW_ACK_SIZE: {
          if (payload.length >= 4) serverWindowAckSize = payload.readUInt32BE(0)
          return
        }
        case MSG_SET_PEER_BANDWIDTH: {
          if (payload.length >= 4) {
            const size = payload.readUInt32BE(0)
            const ackSize = Buffer.allocUnsafe(4)
            ackSize.writeUInt32BE(Math.min(size || CLIENT_WINDOW_ACK_SIZE, CLIENT_WINDOW_ACK_SIZE), 0)
            sendRtmpMessage(2, MSG_WINDOW_ACK_SIZE, 0, ackSize)
          }
          return
        }
        case MSG_USER_CONTROL: {
          if (payload.length < 2) return
          const eventType = payload.readUInt16BE(0)
          if (eventType === USER_CTRL_PING_REQUEST && payload.length >= 6) {
            const pong = Buffer.allocUnsafe(6)
            pong.writeUInt16BE(USER_CTRL_PING_RESPONSE, 0)
            payload.copy(pong, 2, 2, 6)
            sendRtmpMessage(2, MSG_USER_CONTROL, 0, pong)
          } else if (eventType === USER_CTRL_STREAM_EOF) {
            const targetStream = payload.length >= 6 ? payload.readUInt32BE(2) : streamId
            if (phase === 'playing' && (!streamId || targetStream === streamId)) {
              if (emittedMedia) succeed({ kind: 'ended' })
              else fail(new StreamFailureError({ stage: 'resolve', code: 'rtmp-stream-not-found', message: '未找到该 RTMP 直播流或主播尚未开播', nonRetryable: true }))
            }
          }
          return
        }
        default:
          return
      }
    }

    const handleMessage = (message: RtmpMessage, takeOwnership: () => OwnedBuffer | null) => {
      if (isStopping()) return
      switch (message.messageTypeId) {
        case MSG_SET_CHUNK_SIZE:
        case MSG_ABORT:
        case MSG_ACK:
        case MSG_USER_CONTROL:
        case MSG_WINDOW_ACK_SIZE:
        case MSG_SET_PEER_BANDWIDTH:
          handleControl(message)
          return
        case MSG_AMF0_COMMAND:
          handleCommand(message.payload)
          return
        case MSG_AMF3_COMMAND:
          if (message.payload.length > 1 && message.payload[0] === 0x00) {
            handleCommand(message.payload.subarray(1))
          } else if (phase !== 'playing') {
            fail(new StreamFailureError({ stage: 'connect', code: 'rtmp-protocol-error', message: '不支持的 AMF3 控制消息格式', nonRetryable: true }))
          }
          return
        case MSG_AUDIO:
        case MSG_VIDEO:
        case MSG_AMF0_DATA:
          if (phase === 'playing' && (message.messageStreamId === streamId || message.messageStreamId === 0)) {
            emitFlvTag(message.messageTypeId, message.timestamp, message.payload)
          }
          return
        case MSG_AMF3_DATA:
          if (phase === 'playing' && (message.messageStreamId === streamId || message.messageStreamId === 0)
            && message.payload.length > 1 && message.payload[0] === 0x00) {
            emitFlvTag(MSG_AMF0_DATA, message.timestamp, message.payload.subarray(1))
          }
          return
        case MSG_AGGREGATE:
          if (phase === 'playing' && (message.messageStreamId === streamId || message.messageStreamId === 0)) {
            handleAggregate(message, takeOwnership)
          }
          return
        default:
          return
      }
    }

    const maybeSendAck = () => {
      if (serverWindowAckSize <= 0 || isStopping()) return
      const threshold = Math.max(1, serverWindowAckSize >>> 1)
      if (((receivedBytes - lastAckBytes) >>> 0) >= threshold) {
        lastAckBytes = receivedBytes
        const ack = Buffer.allocUnsafe(4)
        ack.writeUInt32BE(receivedBytes >>> 0, 0)
        sendRtmpMessage(2, MSG_ACK, 0, ack)
      }
    }

    const sendConnect = () => {
      const setChunk = Buffer.allocUnsafe(4)
      setChunk.writeUInt32BE(OUTGOING_CHUNK_SIZE, 0)
      sendRtmpMessage(2, MSG_SET_CHUNK_SIZE, 0, setChunk)
      outChunkSize = OUTGOING_CHUNK_SIZE

      sendRtmpMessage(3, MSG_AMF0_COMMAND, 0, encodeAmf0Values([
        'connect',
        1,
        {
          app: target.app,
          flashVer: 'LNX 9,0,124,2',
          tcUrl: target.tcUrl,
          fpad: false,
          capabilities: 15,
          audioCodecs: 0x0fff,
          videoCodecs: 0x00ff,
          videoFunction: 1,
          objectEncoding: 0,
          fourCcList: [...ENHANCED_RTMP_FOURCC],
        },
      ]))
    }

    const shouldPauseParser = () => waitingDrain || isStopping() || pendingAggregate !== null

    const finishAfterSocketEnd = () => {
      if (isStopping()) return
      if (phase === 'playing' && emittedMedia) succeed({ kind: 'ended' })
      else if (phase === 'handshake-s0s1' || phase === 'handshake-s2') {
        fail(new StreamFailureError({ stage: 'connect', code: 'rtmp-handshake-failed', message: 'RTMP 握手未完成，连接已断开' }))
      } else {
        fail(new StreamFailureError({ stage: 'connect', code: 'connection-failed', message: 'RTMP 连接已意外断开' }))
      }
    }

    const resumePlaybackPump = () => {
      if (isStopping() || waitingDrain || aggregateTimer !== undefined) return
      try {
        if (deferredTag) {
          const next = deferredTag
          deferredTag = null
          writeOutput(next)
          if (waitingDrain || isStopping()) return
        }
        if (pendingAggregate) {
          pumpAggregate()
          if (waitingDrain || isStopping() || aggregateTimer !== undefined) return
        }
        parser.pump(handleMessage, shouldPauseParser)
        maybeSendAck()
        if (!waitingDrain && !isStopping() && !pendingAggregate && aggregateTimer === undefined) {
          if (socketEnded) {
            finishAfterSocketEnd()
          } else {
            if (!socket.destroyed) socket.resume()
            armIdleTimer()
          }
        }
      } catch (error) {
        fail(error)
      }
    }

    const onData = (chunk: Buffer) => {
      if (isStopping()) return
      receivedBytes = (receivedBytes + chunk.length) >>> 0
      options.onBytes?.(chunk.length)
      if (phase === 'playing') armIdleTimer()
      try {
        if (phase === 'handshake-s0s1' || phase === 'handshake-s2') {
          handshakeQueue.push(chunk)
          if (phase === 'handshake-s0s1') {
            if (handshakeQueue.length < 1 + HANDSHAKE_SIZE) return
            const s0s1 = handshakeQueue.takeCopy(1 + HANDSHAKE_SIZE)
            try {
              const version = s0s1.buffer[0]!
              if (version === 0x06 || version === 0x08 || version === 0x09) {
                fail(new StreamFailureError({
                  stage: 'connect',
                  code: 'rtmp-encrypted-unsupported',
                  message: '暂不支持加密 RTMPE 协议，请使用 RTMP 或 RTMPS',
                  nonRetryable: true,
                }))
                return
              }
              if (version !== 0x03) {
                fail(new StreamFailureError({
                  stage: 'connect',
                  code: 'rtmp-handshake-failed',
                  message: 'RTMP 握手版本不受支持',
                  nonRetryable: true,
                }))
                return
              }
              sendRaw(s0s1.buffer.subarray(1, 1 + HANDSHAKE_SIZE))
              phase = 'handshake-s2'
            } finally {
              s0s1.release()
            }
          }
          if (phase === 'handshake-s2') {
            if (handshakeQueue.length < HANDSHAKE_SIZE) return
            const s2 = handshakeQueue.takeCopy(HANDSHAKE_SIZE)
            s2.release()
            phase = 'connecting'
            sendConnect()
            if (handshakeQueue.length > 0) {
              parser.drainFrom(handshakeQueue)
              parser.pump(handleMessage, shouldPauseParser)
            }
          }
          return
        }

        parser.feed(chunk, handleMessage, shouldPauseParser)
        maybeSendAck()
      } catch (error) {
        fail(error)
      }
    }

    const onDrain = () => {
      if (isStopping()) return
      waitingDrain = false
      clearBackpressureTimer()
      resumePlaybackPump()
    }

    const onAbort = () => {
      fail(options.signal.reason ?? new DOMException('Aborted', 'AbortError'))
    }

    const onSocketError = (error: Error) => {
      fail(classifyNetworkFailure(error, 'connect'))
    }

    const onSocketEnd = () => {
      if (isStopping()) return
      socketEnded = true
      if (waitingDrain || pendingAggregate !== null || aggregateTimer !== undefined) return
      finishAfterSocketEnd()
    }

    const onSocketClose = () => {
      if (isStopping()) return
      socketEnded = true
      if (waitingDrain || pendingAggregate !== null || aggregateTimer !== undefined) return
      finishAfterSocketEnd()
    }

    if (options.output) {
      attachOutput(options.output)
    }

    if (options.signal.aborted) {
      onAbort()
      return
    }

    options.signal.addEventListener('abort', onAbort, { once: true })
    socket.on('data', onData)
    socket.once('error', onSocketError)
    socket.once('end', onSocketEnd)
    socket.once('close', onSocketClose)

    // Absolute deadline for handshake + connect + createStream (never reset by trickle chunks).
    if (options.connectTimeoutMs > 0) {
      handshakeTimer = setTimeout(() => {
        fail(new StreamFailureError({ stage: 'connect', code: 'connection-timeout', message: 'RTMP 握手或建链超时' }))
      }, options.connectTimeoutMs)
    }

    const c0c1 = Buffer.allocUnsafe(1 + HANDSHAKE_SIZE)
    c0c1[0] = 0x03
    c0c1.writeUInt32BE(0, 1)
    c0c1.writeUInt32BE(0, 5)
    randomBytes(HANDSHAKE_SIZE - 8).copy(c0c1, 9)
    sendRaw(c0c1)
    socket.resume()
  })
}

async function connectRtmpTransport(
  target: ParsedRtmpUrl,
  hop: number,
  access: MediaAccess,
  network: NetworkContext,
  resolve: Resolver,
  connectTimeoutMs: number,
  signal: AbortSignal,
  ca?: string | Buffer | Array<string | Buffer>,
): Promise<Socket> {
  // Route using scheme+host only so private stream keys never reach PAC scripts.
  const routeUrl = `${target.protocol}//${target.host}/`
  const routes = routeCandidates(await withAbort(() => network.route(routeUrl), signal))
  // Treat RTMPS as credential-bearing because RTMP playpath/query typically carries stream keys/tokens.
  const tlsPolicy = mediaTlsPolicy(network.media, target.href, target.protocol === 'rtmps:')

  for (let index = 0; index < routes.length; index++) {
    signal.throwIfAborted()
    const route = routes[index]!
    const hasNext = index < routes.length - 1
    if (route.kind === 'unsupported') {
      if (hasNext) continue
      throw new StreamFailureError({
        stage: 'proxy',
        code: route.reason === 'socks4-unsupported' ? 'socks4-unsupported' : 'proxy-type-unsupported',
        message: route.reason === 'socks4-unsupported'
          ? '系统代理要求 SOCKS4，当前不支持，请在代理软件中改用 SOCKS5 或 HTTP'
          : '系统代理类型不受支持，请检查代理设置',
        nonRetryable: true,
      })
    }

    try {
      let socket: Socket
      const targetUrl = new URL(target.href)
      const isEntryHop = access.entry && hop === 0
      if (route.kind === 'direct') {
        const addresses = await resolveValidatedAddresses(target.bareHost, resolve, signal)
        if (!network.media?.allowPrivate && !access.scope.permits(targetUrl, addresses, isEntryHop, false)) {
          throw new StreamFailureError({
            stage: 'resolve',
            code: 'media-network-boundary',
            message: 'RTMP 目标尝试访问未授权的本机或局域网来源，请手动添加该来源',
            nonRetryable: true,
          })
        }
        socket = await dialPinnedTcp(target.bareHost, target.port, addresses, connectTimeoutMs, signal)
        if (target.protocol === 'rtmps:') {
          socket = await upgradeTls(socket, target.bareHost, tlsPolicy.verifyTls, connectTimeoutMs, signal, ca)
        }
        access.scope.permits(targetUrl, addresses, isEntryHop, true)
      } else {
        const strictPrivateBoundary = !network.media?.allowPrivate
        // Only an explicit local-host hop-0 entry matching the scope's own origin may skip local DNS pinning.
        const canUseExplicitLocalProxyEntry = isEntryHop
          && access.scope.isExplicitLocalHost
          && !access.scope.classifiedPublic
          && target.origin === access.scope.origin
        let pinnedProxyTarget: string | undefined
        let checkedAddresses: string[] = []
        if (strictPrivateBoundary && !canUseExplicitLocalProxyEntry) {
          try {
            checkedAddresses = await resolveValidatedAddresses(target.bareHost, resolve, signal)
          } catch {
            throw new StreamFailureError({
              stage: 'resolve',
              code: 'media-network-boundary',
              message: '无法确认 RTMP 目标的网络边界，已拒绝该代理连接',
              nonRetryable: true,
            })
          }
          if (!access.scope.permits(targetUrl, checkedAddresses, isEntryHop, false)) {
            throw new StreamFailureError({
              stage: 'resolve',
              code: 'media-network-boundary',
              message: 'RTMP 目标尝试访问未授权的本机或局域网来源，请手动添加该来源',
              nonRetryable: true,
            })
          }
          pinnedProxyTarget = checkedAddresses[0]!
        } else if (strictPrivateBoundary && !access.scope.permits(targetUrl, [], isEntryHop, false)) {
          throw new StreamFailureError({
            stage: 'resolve',
            code: 'media-network-boundary',
            message: 'RTMP 目标尝试访问未授权的本机或局域网来源，请手动添加该来源',
            nonRetryable: true,
          })
        }
        socket = await dialProxiedRtmp(route, target, tlsPolicy, connectTimeoutMs, signal, pinnedProxyTarget, ca)
        access.scope.permits(targetUrl, checkedAddresses, isEntryHop, true)
      }
      return socket
    } catch (error) {
      signal.throwIfAborted()
      if (route.kind !== 'direct' && hasNext && isProxyConnectFailure(error)) continue
      if (error instanceof StreamFailureError) throw error
      throw new StreamFailureError(classifyNetworkFailure(error, route.kind === 'direct' ? 'connect' : 'proxy'))
    }
  }

  throw new StreamFailureError({ stage: 'proxy', code: 'proxy-type-unsupported', message: '系统代理没有可用的连接候选', nonRetryable: true })
}

async function resolveValidatedAddresses(bareHost: string, resolve: Resolver, signal: AbortSignal): Promise<string[]> {
  if (isIP(bareHost) !== 0) return [bareHost]
  let addresses: string[]
  try {
    addresses = await withAbort(() => resolve(bareHost), signal)
  } catch (error) {
    throw new StreamFailureError({ stage: 'connect', code: 'dns-failed', message: '域名解析失败', detail: classifyNetworkFailure(error, 'connect').detail })
  }
  if (!Array.isArray(addresses) || addresses.length === 0 || addresses.length > MAX_DNS_ADDRESSES
    || !addresses.every(address => typeof address === 'string' && isIP(address) !== 0)) {
    throw new StreamFailureError({ stage: 'connect', code: 'dns-failed', message: '域名没有返回有效的 IP 地址' })
  }
  return [...new Set(addresses)]
}

function dialPinnedTcp(
  bareHost: string,
  port: number,
  addresses: readonly string[],
  timeoutMs: number,
  signal: AbortSignal,
): Promise<Socket> {
  return new Promise<Socket>((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason ?? new DOMException('Aborted', 'AbortError')); return }
    const hostLower = bareHost.toLowerCase()
    const records = addresses.map(address => ({ address, family: isIP(address) }))
    const multiAddress = records.length > 1
    const lookup: LookupFunction = (target, options, callback) => {
      if (target.toLowerCase().replace(/^\[|\]$/g, '') !== hostLower) {
        queueMicrotask(() => callback(Object.assign(new Error('Unvalidated connection target'), { code: 'ENOTFOUND' }), ''))
        return
      }
      const family = options.family === 'IPv4' ? 4 : options.family === 'IPv6' ? 6 : options.family
      const selected = records.filter(record => !family || record.family === family)
      queueMicrotask(() => {
        if (!selected.length) callback(Object.assign(new Error('Unvalidated connection target'), { code: 'ENOTFOUND' }), '')
        else if (options.all) callback(null, selected.map(record => ({ ...record })))
        else callback(null, selected[0]!.address, selected[0]!.family)
      })
    }

    const socket = createConnection({
      host: bareHost,
      port,
      ...(isIP(bareHost) === 0 ? { lookup } : {}),
      autoSelectFamily: multiAddress,
      ...(multiAddress ? { autoSelectFamilyAttemptTimeout: Math.max(10, Math.min(timeoutMs, AUTO_SELECT_FAMILY_ATTEMPT_TIMEOUT_MS)) } : {}),
    })

    let settled = false
    const cleanup = () => {
      if (timer) clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      socket.removeListener('connect', onConnect)
      socket.removeListener('error', onError)
    }
    const fail = (error: unknown) => {
      if (settled) return
      settled = true
      cleanup()
      safeDestroySocket(socket)
      reject(error)
    }
    const onConnect = () => {
      if (settled) return
      settled = true
      cleanup()
      socket.setNoDelay(true)
      socket.pause()
      resolve(socket)
    }
    const onError = (error: Error) => fail(error)
    const onAbort = () => fail(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    const timer = timeoutMs > 0 ? setTimeout(() => {
      fail(Object.assign(new Error('Connection timed out'), { code: 'ETIMEDOUT' }))
    }, timeoutMs) : undefined

    signal.addEventListener('abort', onAbort, { once: true })
    socket.once('connect', onConnect)
    socket.once('error', onError)
  })
}

function upgradeTls(
  socket: Socket,
  bareHost: string,
  verifyTls: boolean,
  timeoutMs: number,
  signal: AbortSignal,
  ca?: string | Buffer | Array<string | Buffer>,
): Promise<TLSSocket> {
  return new Promise<TLSSocket>((resolve, reject) => {
    if (signal.aborted) {
      safeDestroySocket(socket)
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
      return
    }
    socket.resume()
    const isDnsName = isIP(bareHost) === 0
    const tlsSocket = tlsConnect({
      socket,
      // Always pass `host` so Node verifies certificate identity against IP literals too,
      // while omitting SNI for IP addresses per RFC 6066.
      host: bareHost,
      ...(isDnsName ? { servername: bareHost } : {}),
      rejectUnauthorized: verifyTls,
      ...(ca ? { ca } : {}),
    })

    let settled = false
    const cleanup = () => {
      if (timer) clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      tlsSocket.removeListener('secureConnect', onSecureConnect)
      tlsSocket.removeListener('error', onError)
      tlsSocket.removeListener('close', onClose)
    }
    const fail = (error: unknown) => {
      if (settled) return
      settled = true
      cleanup()
      safeDestroySocket(tlsSocket)
      reject(error)
    }
    const onSecureConnect = () => {
      if (settled) return
      settled = true
      cleanup()
      tlsSocket.pause()
      resolve(tlsSocket)
    }
    const onError = (error: Error) => fail(error)
    const onClose = () => fail(Object.assign(new Error('TLS handshake closed'), { code: 'ERR_TLS_HANDSHAKE' }))
    const onAbort = () => fail(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    const timer = timeoutMs > 0 ? setTimeout(() => {
      fail(Object.assign(new Error('TLS handshake timed out'), { code: 'ETIMEDOUT' }))
    }, timeoutMs) : undefined

    signal.addEventListener('abort', onAbort, { once: true })
    tlsSocket.once('secureConnect', onSecureConnect)
    tlsSocket.once('error', onError)
    tlsSocket.once('close', onClose)
  })
}

interface ProxyCredentials {
  hasAuth: boolean
  username: string
  password: string
}

function parseProxyCredentials(proxy: URL, socks5: boolean): ProxyCredentials {
  if (!proxy.username && !proxy.password) {
    return { hasAuth: false, username: '', password: '' }
  }
  let username: string
  let password: string
  try {
    username = proxy.username ? decodeURIComponent(proxy.username) : ''
    password = proxy.password ? decodeURIComponent(proxy.password) : ''
  } catch {
    throw new StreamFailureError({ stage: 'proxy', code: 'proxy-type-unsupported', message: '代理认证凭据编码无效，请检查代理设置', nonRetryable: true })
  }
  if (socks5 && (Buffer.byteLength(username, 'utf8') > 255 || Buffer.byteLength(password, 'utf8') > 255)) {
    throw new StreamFailureError({ stage: 'proxy', code: 'proxy-rejected', message: 'SOCKS5 代理凭据长度超出限制' })
  }
  return { hasAuth: true, username, password }
}

async function dialProxiedRtmp(
  route: NetworkRoute,
  target: ParsedRtmpUrl,
  tlsPolicy: { verifyTls: boolean; verifyProxyTls: boolean },
  timeoutMs: number,
  signal: AbortSignal,
  pinnedTargetIp?: string,
  ca?: string | Buffer | Array<string | Buffer>,
): Promise<Socket> {
  if ((route.kind !== 'http' && route.kind !== 'socks5') || !route.proxyUrl) {
    throw new StreamFailureError({ stage: 'proxy', code: 'proxy-type-unsupported', message: '系统代理类型不受支持', nonRetryable: true })
  }
  const proxy = new URL(route.proxyUrl)
  const credentials = parseProxyCredentials(proxy, route.kind === 'socks5')
  const proxyBareHost = proxy.hostname.replace(/^\[|\]$/g, '')
  const proxyPort = Number(proxy.port) || (proxy.protocol === 'https:' ? 443 : proxy.protocol === 'socks5:' ? 1080 : 80)
  // Authenticated HTTPS proxies must always verify the proxy server certificate.
  const verifyProxyTls = credentials.hasAuth || tlsPolicy.verifyProxyTls

  let proxySocket: Socket
  try {
    proxySocket = await dialProxySocket(proxyBareHost, proxyPort, proxy.protocol === 'https:', verifyProxyTls, timeoutMs, signal, ca)
  } catch (error) {
    if (error instanceof Error && CONNECT_CODES.has(String((error as NodeJS.ErrnoException).code))) {
      markProxyConnectFailure(error)
    }
    throw error
  }

  try {
    const connectHost = pinnedTargetIp
      ? (isIPv6(pinnedTargetIp) ? `[${pinnedTargetIp}]` : pinnedTargetIp)
      : target.hostname
    const socksHost = pinnedTargetIp ?? target.bareHost

    let tunnel: Socket
    if (route.kind === 'http') {
      tunnel = await establishHttpConnectTunnel(proxySocket, credentials, connectHost, target.port, timeoutMs, signal)
    } else {
      tunnel = await establishSocks5Tunnel(proxySocket, credentials, socksHost, target.port, timeoutMs, signal)
    }

    if (target.protocol === 'rtmps:') {
      // Preserve the original hostname for TLS certificate verification even when dialing a pinned IP.
      return await upgradeTls(tunnel, target.bareHost, tlsPolicy.verifyTls, timeoutMs, signal, ca)
    }
    return tunnel
  } catch (error) {
    safeDestroySocket(proxySocket)
    throw error
  }
}

async function dialProxySocket(
  bareHost: string,
  port: number,
  useTls: boolean,
  verifyProxyTls: boolean,
  timeoutMs: number,
  signal: AbortSignal,
  ca?: string | Buffer | Array<string | Buffer>,
): Promise<Socket> {
  const tcpSocket = await new Promise<Socket>((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason ?? new DOMException('Aborted', 'AbortError')); return }
    const literalIp = isIP(bareHost) !== 0
    const socket = createConnection({
      host: bareHost,
      port,
      autoSelectFamily: !literalIp,
      ...(literalIp ? {} : { autoSelectFamilyAttemptTimeout: Math.max(10, Math.min(timeoutMs, AUTO_SELECT_FAMILY_ATTEMPT_TIMEOUT_MS)) }),
    })

    let settled = false
    const cleanup = () => {
      if (timer) clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      socket.removeListener('connect', onReady)
      socket.removeListener('error', onError)
    }
    const fail = (error: unknown) => {
      if (settled) return
      settled = true
      cleanup()
      safeDestroySocket(socket)
      reject(error)
    }
    const onReady = () => {
      if (settled) return
      settled = true
      cleanup()
      socket.setNoDelay(true)
      resolve(socket)
    }
    const onError = (error: Error) => fail(error)
    const onAbort = () => fail(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    const timer = timeoutMs > 0 ? setTimeout(() => {
      fail(markProxyConnectFailure(Object.assign(new Error('Proxy connection timed out'), { code: 'ETIMEDOUT' })))
    }, timeoutMs) : undefined

    signal.addEventListener('abort', onAbort, { once: true })
    socket.once('connect', onReady)
    socket.once('error', onError)
  })
  if (!useTls) return tcpSocket
  const tlsSocket = await upgradeTls(tcpSocket, bareHost, verifyProxyTls, timeoutMs, signal, ca)
  tlsSocket.resume()
  return tlsSocket
}

function establishHttpConnectTunnel(
  socket: Socket,
  credentials: ProxyCredentials,
  targetHost: string,
  targetPort: number,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<Socket> {
  return new Promise<Socket>((resolve, reject) => {
    if (signal.aborted) {
      safeDestroySocket(socket)
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
      return
    }
    let buffered: Buffer = Buffer.alloc(0)
    let settled = false
    const cleanup = () => {
      if (timer) clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      socket.removeListener('data', onData)
      socket.removeListener('error', onError)
      socket.removeListener('close', onClose)
    }
    const fail = (error: unknown) => {
      if (settled) return
      settled = true
      cleanup()
      safeDestroySocket(socket)
      reject(error)
    }
    const onData = (chunk: Buffer) => {
      if (buffered.length + chunk.length > MAX_PROXY_HEADER_BYTES) {
        const probe = Buffer.concat([buffered, chunk.subarray(0, Math.max(0, MAX_PROXY_HEADER_BYTES - buffered.length))])
        if (probe.indexOf('\r\n\r\n') === -1) {
          fail(new StreamFailureError({ stage: 'proxy', code: 'proxy-rejected', message: '代理响应头超过上限' }))
          return
        }
      }
      buffered = buffered.length ? Buffer.concat([buffered, chunk]) : chunk
      const headerEnd = buffered.indexOf('\r\n\r\n')
      if (headerEnd === -1) {
        if (buffered.length > MAX_PROXY_HEADER_BYTES) {
          fail(new StreamFailureError({ stage: 'proxy', code: 'proxy-rejected', message: '代理响应头超过上限' }))
        }
        return
      }
      if (headerEnd + 4 > MAX_PROXY_HEADER_BYTES) {
        fail(new StreamFailureError({ stage: 'proxy', code: 'proxy-rejected', message: '代理响应头超过上限' }))
        return
      }
      const statusLine = buffered.subarray(0, headerEnd).toString('latin1').split('\r\n', 1)[0] ?? ''
      const match = /^HTTP\/1\.[01]\s+(\d{3})\b/.exec(statusLine)
      const status = match ? Number(match[1]) : 0
      if (status !== 200) {
        fail(new StreamFailureError({
          stage: 'proxy',
          code: 'proxy-rejected',
          message: '代理拒绝连接或认证失败',
        }))
        return
      }
      settled = true
      cleanup()
      const trailing = buffered.subarray(headerEnd + 4)
      socket.pause()
      if (trailing.length > 0) socket.unshift(trailing)
      resolve(socket)
    }
    const onError = (error: Error) => fail(error)
    const onClose = () => fail(new StreamFailureError({ stage: 'proxy', code: 'proxy-failed', message: '代理连接已关闭' }))
    const onAbort = () => fail(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    const timer = timeoutMs > 0 ? setTimeout(() => {
      fail(Object.assign(new Error('代理请求建立超时'), { code: 'UND_ERR_PROXY_HANDSHAKE_TIMEOUT' }))
    }, timeoutMs) : undefined

    signal.addEventListener('abort', onAbort, { once: true })
    socket.on('data', onData)
    socket.once('error', onError)
    socket.once('close', onClose)

    const authority = `${targetHost}:${targetPort}`
    const lines = [`CONNECT ${authority} HTTP/1.1`, `Host: ${authority}`]
    if (credentials.hasAuth) {
      const token = Buffer.from(`${credentials.username}:${credentials.password}`, 'utf8').toString('base64')
      lines.push(`Proxy-Authorization: Basic ${token}`)
    }
    lines.push('Proxy-Connection: keep-alive', '', '')
    socket.write(lines.join('\r\n'))
  })
}

function establishSocks5Tunnel(
  socket: Socket,
  credentials: ProxyCredentials,
  targetBareHost: string,
  targetPort: number,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<Socket> {
  const userBytes = credentials.hasAuth ? Buffer.from(credentials.username, 'utf8') : Buffer.alloc(0)
  const passBytes = credentials.hasAuth ? Buffer.from(credentials.password, 'utf8') : Buffer.alloc(0)

  let connectRequest: Buffer
  try {
    connectRequest = buildSocks5ConnectPacket(targetBareHost, targetPort)
  } catch (error) {
    safeDestroySocket(socket)
    return Promise.reject(error)
  }

  return new Promise<Socket>((resolve, reject) => {
    if (signal.aborted) {
      safeDestroySocket(socket)
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
      return
    }
    let state: 'greeting' | 'auth' | 'connect' = 'greeting'
    let buffered: Buffer = Buffer.alloc(0)
    let settled = false
    const cleanup = () => {
      if (timer) clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      socket.removeListener('data', onData)
      socket.removeListener('error', onError)
      socket.removeListener('close', onClose)
    }
    const fail = (error: unknown) => {
      if (settled) return
      settled = true
      cleanup()
      safeDestroySocket(socket)
      reject(error)
    }
    const succeed = (remaining: Buffer) => {
      if (settled) return
      settled = true
      cleanup()
      socket.pause()
      if (remaining.length > 0) socket.unshift(remaining)
      resolve(socket)
    }
    const onData = (chunk: Buffer) => {
      if (buffered.length + chunk.length > MAX_PROXY_HEADER_BYTES) {
        fail(new StreamFailureError({ stage: 'proxy', code: 'proxy-rejected', message: 'SOCKS5 代理握手响应超过上限' }))
        return
      }
      buffered = buffered.length ? Buffer.concat([buffered, chunk]) : chunk
      while (!settled) {
        if (state === 'greeting') {
          if (buffered.length < 2) return
          const version = buffered[0]!
          const method = buffered[1]!
          buffered = buffered.subarray(2)
          if (version !== 0x05) { fail(Object.assign(new Error('Invalid SOCKS version'), { code: 'UND_ERR_SOCKS5_VERSION' })); return }
          if (method === 0xff) { fail(Object.assign(new Error('SOCKS5 auth rejected'), { code: 'UND_ERR_SOCKS5_AUTH_REJECTED' })); return }
          if (method === 0x02) {
            if (!credentials.hasAuth) { fail(Object.assign(new Error('SOCKS5 auth required'), { code: 'UND_ERR_SOCKS5_AUTH_FAILED' })); return }
            state = 'auth'
            const packet = Buffer.allocUnsafe(3 + userBytes.length + passBytes.length)
            packet[0] = 0x01
            packet[1] = userBytes.length
            userBytes.copy(packet, 2)
            packet[2 + userBytes.length] = passBytes.length
            passBytes.copy(packet, 3 + userBytes.length)
            socket.write(packet)
            continue
          }
          if (method === 0x00) {
            state = 'connect'
            socket.write(connectRequest)
            continue
          }
          fail(Object.assign(new Error('Unsupported SOCKS5 auth method'), { code: 'UND_ERR_SOCKS5_AUTH_METHOD' }))
          return
        }
        if (state === 'auth') {
          if (buffered.length < 2) return
          const version = buffered[0]!
          const status = buffered[1]!
          buffered = buffered.subarray(2)
          if (version !== 0x01 || status !== 0x00) {
            fail(Object.assign(new Error('SOCKS5 authentication failed'), { code: 'UND_ERR_SOCKS5_AUTH_FAILED' }))
            return
          }
          state = 'connect'
          socket.write(connectRequest)
          continue
        }
        if (buffered.length < 4) return
        const version = buffered[0]!
        const reply = buffered[1]!
        const addressType = buffered[3]!
        if (version !== 0x05) { fail(Object.assign(new Error('Invalid SOCKS5 reply'), { code: 'UND_ERR_SOCKS5_REPLY_VERSION' })); return }
        let responseLength: number
        if (addressType === 0x01) responseLength = 10
        else if (addressType === 0x03) {
          if (buffered.length < 5) return
          responseLength = 5 + buffered[4]! + 2
        } else if (addressType === 0x04) responseLength = 22
        else { fail(Object.assign(new Error('Invalid SOCKS5 address type'), { code: 'UND_ERR_SOCKS5_ADDR_TYPE' })); return }
        if (buffered.length < responseLength) return
        if (reply !== 0x00) { fail(Object.assign(new Error(`SOCKS5 reply ${reply}`), { code: `UND_ERR_SOCKS5_REPLY_${reply}` })); return }
        succeed(buffered.subarray(responseLength))
        return
      }
    }
    const onError = (error: Error) => fail(error)
    const onClose = () => fail(Object.assign(new Error('SOCKS5 proxy closed'), { code: 'ECONNRESET' }))
    const onAbort = () => fail(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    const timer = timeoutMs > 0 ? setTimeout(() => {
      fail(Object.assign(new Error('代理请求建立超时'), { code: 'UND_ERR_PROXY_HANDSHAKE_TIMEOUT' }))
    }, timeoutMs) : undefined

    signal.addEventListener('abort', onAbort, { once: true })
    socket.on('data', onData)
    socket.once('error', onError)
    socket.once('close', onClose)
    socket.write(Buffer.from(credentials.hasAuth ? [0x05, 0x02, 0x02, 0x00] : [0x05, 0x01, 0x00]))
  })
}

function buildSocks5ConnectPacket(bareHost: string, targetPort: number): Buffer {
  let type: number
  let address: Buffer
  if (isIPv4(bareHost)) {
    type = 0x01
    address = Buffer.from(bareHost.split('.').map(Number))
  } else if (isIPv6(bareHost)) {
    type = 0x04
    address = parseIPv6Bytes(bareHost)
  } else {
    const domain = Buffer.from(bareHost, 'utf8')
    if (!domain.length || domain.length > 255) {
      throw Object.assign(new Error('Invalid SOCKS5 target host'), { code: 'UND_ERR_SOCKS5_ADDR_TYPE' })
    }
    type = 0x03
    address = Buffer.concat([Buffer.from([domain.length]), domain])
  }
  const packet = Buffer.allocUnsafe(4 + address.length + 2)
  packet[0] = 0x05
  packet[1] = 0x01
  packet[2] = 0x00
  packet[3] = type
  address.copy(packet, 4)
  packet.writeUInt16BE(targetPort, 4 + address.length)
  return packet
}

function parseIPv6Bytes(address: string): Buffer {
  const buffer = Buffer.alloc(16)
  let normalized = address
  if (address.includes('.')) {
    const lastColon = address.lastIndexOf(':')
    const ipv4 = address.slice(lastColon + 1)
    if (isIPv4(ipv4)) {
      const octets = ipv4.split('.').map(Number)
      const high = ((octets[0]! << 8) | octets[1]!).toString(16)
      const low = ((octets[2]! << 8) | octets[3]!).toString(16)
      normalized = `${address.slice(0, lastColon)}:${high}:${low}`
    }
  }
  const doubleColon = normalized.indexOf('::')
  if (doubleColon !== -1) {
    const before = normalized.slice(0, doubleColon)
    const after = normalized.slice(doubleColon + 2)
    const beforeParts = before ? before.split(':') : []
    const afterParts = after ? after.split(':') : []
    let offset = 0
    for (const part of beforeParts) { buffer.writeUInt16BE(parseInt(part, 16), offset); offset += 2 }
    offset = 16 - afterParts.length * 2
    for (const part of afterParts) { buffer.writeUInt16BE(parseInt(part, 16), offset); offset += 2 }
  } else {
    const parts = normalized.split(':')
    for (let index = 0; index < parts.length; index++) buffer.writeUInt16BE(parseInt(parts[index]!, 16), index * 2)
  }
  return buffer
}

function asRecord(value: Amf0Value | undefined): Record<string, Amf0Value> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined
}

function extractRtmpRedirect(info: Record<string, Amf0Value> | undefined): string | null {
  if (!info) return null
  const ex = asRecord(info.ex)
  if (ex && ex.code === 302 && typeof ex.redirect === 'string' && !/[\x00-\x1f\x7f]/.test(ex.redirect) && ex.redirect.trim()) {
    return ex.redirect.trim()
  }
  if (typeof info.redirect === 'string' && !/[\x00-\x1f\x7f]/.test(info.redirect) && info.redirect.trim()) {
    return info.redirect.trim()
  }
  return null
}

function safeDestroySocket(socket: Socket): void {
  if (socket.destroyed) return
  if (socket.listenerCount('error') === 0) socket.on('error', () => {})
  socket.destroy()
}

async function withAbort<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  let abort = () => {}
  try {
    return await Promise.race([
      operation(),
      new Promise<never>((_resolve, reject) => {
        abort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
        signal.addEventListener('abort', abort, { once: true })
        if (signal.aborted) abort()
      }),
    ])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}
