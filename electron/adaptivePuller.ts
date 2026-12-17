import type { NetworkContext } from '../server/networkPolicy'
import { StreamFailureError, classifyNetworkFailure } from '../server/networkFailure'
import type { Writable } from 'node:stream'
import { PinnedDispatcherPool, ProxyError, safeFetch, type Resolver } from '../server/safeFetch'
import type { ProxyConfig } from '../server/config'

/** Signed source URLs stay in main-process memory and must never enter state or IPC. */
export type AdaptiveSource = {
  videoUrl: string
  audioUrl: string
  videoContainer: 'webm' | 'mp4'
  height: number
}

export type AdaptivePullCode = 'adaptive-expired' | 'adaptive-request-failed' | 'adaptive-invalid-head'
  | 'adaptive-unsafe-url' | 'adaptive-segment-too-large' | 'adaptive-pipe-failed' | 'adaptive-aborted'

/** Only fixed codes and HTTP status leave the acquisition boundary, never upstream errors. */
export class AdaptivePullError extends Error {
  constructor(readonly code: AdaptivePullCode, readonly status?: number) {
    super(code)
    this.name = 'AdaptivePullError'
  }
}

export interface AdaptivePullOptions {
  video: Writable
  audio: Writable
  signal: AbortSignal
  network?: NetworkContext
  fetchImpl?: typeof fetch
  resolve?: Resolver
  now?: () => number
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  requestTimeoutMs?: number
  headersTimeoutMs?: number
  bodyIdleTimeoutMs?: number
  /** Delay before launching a parallel backup connection for a slow live segment (0 disables). */
  hedgeDelayMs?: number
  maxSegmentBytes?: number
  /** Shared hard byte cap across both tracks, prefetches and hedge legs. */
  maxTotalInflightBytes?: number
  /** Bounded lookahead segment downloads per track when behind the advertised head. */
  prefetch?: number
  /** Optional proactive URL refresh before signed googlevideo URLs expire. */
  refreshSource?: (signal: AbortSignal) => Promise<AdaptiveSource | null | undefined>
  progress?: (event: { track: 'probe' | 'video' | 'audio'; phase: 'received' | 'written'; sq: number; head: number; bytes: number }) => void
}

const DEFAULT_SEGMENT_MS = 5000
const MIN_SEGMENT_MS = 500
const MAX_SEGMENT_MS = 15_000
const MIN_BEHIND_HEAD = 2
const MAX_BEHIND_HEAD = 10
const TARGET_INITIAL_BUFFER_MS = 8_000
const MAX_ATTEMPTS = 3
const MIN_PENDING_POLL_MS = 150
const MAX_PENDING_POLL_MS = 500
const MIN_PENDING_WAIT_MS = 12_000
const MAX_PENDING_POLLS = 60
const DEFAULT_SEGMENT_TIMEOUT_MS = 15_000
const DEFAULT_HEADERS_TIMEOUT_MS = 5_000
const DEFAULT_BODY_IDLE_TIMEOUT_MS = 6_000
const DEFAULT_HEDGE_DELAY_MS = 3_500
const DEFAULT_PREFETCH_AHEAD = 2
const MAX_PREFETCH_AHEAD = 4
const DEFAULT_MAX_TOTAL_INFLIGHT_BYTES = 128 * 1024 * 1024
const MAX_TOTAL_INFLIGHT_BYTES_CEILING = 256 * 1024 * 1024
const MAX_START_ALIGN_STEPS = 6
const MAX_START_ALIGN_REPROBES = 1
const FIRST_RETRY_BACKOFF_MS = 150
const EXPIRE_REFRESH_LEAD_MS = 10 * 60_000
const EXPIRE_REFRESH_COOLDOWN_MS = 2 * 60_000
const policy: ProxyConfig = {
  enabled: true, hosts: ['*.googlevideo.com'], allowNonStandardPorts: false,
  maxRedirects: 3, requestTimeoutMs: DEFAULT_SEGMENT_TIMEOUT_MS,
}

function parseUrlExpireMs(raw: string): number | undefined {
  let url: URL
  try { url = new URL(raw) } catch { return undefined }
  const param = url.searchParams.get('expire') ?? /\/expire\/(\d{9,12})(?:\/|$)/i.exec(url.pathname)?.[1] ?? null
  if (param === null || !/^\d{9,12}$/.test(param)) return undefined
  const ms = Number(param) * 1000
  return Number.isSafeInteger(ms) && ms > 0 ? ms : undefined
}

function parseUrlDurationMs(raw: string): number | undefined {
  let url: URL
  try { url = new URL(raw) } catch { return undefined }
  const param = url.searchParams.get('dur') ?? /\/dur\/(\d+(?:\.\d+)?)(?:\/|$)/i.exec(url.pathname)?.[1] ?? null
  if (param === null || !/^\d+(?:\.\d+)?$/.test(param)) return undefined
  const ms = Math.round(Number(param) * 1000)
  return Number.isFinite(ms) && ms >= MIN_SEGMENT_MS && ms <= MAX_SEGMENT_MS ? ms : undefined
}

function parseHeadTimeMillis(headers: Headers): number | undefined {
  const raw = headers.get('x-head-time-millis')
  if (raw === null || !/^\d+(?:\.\d+)?$/.test(raw)) return undefined
  const value = Number(raw)
  return Number.isFinite(value) && value > 0 && value <= Number.MAX_SAFE_INTEGER ? value : undefined
}

function behindHeadFor(segmentMs: number): number {
  return Math.min(MAX_BEHIND_HEAD, Math.max(MIN_BEHIND_HEAD, Math.ceil(TARGET_INITIAL_BUFFER_MS / segmentMs)))
}

type TrackKind = 'video' | 'audio'
type TrackEstimatorState = {
  currentMs: number
  hasUrlDuration: boolean
  hasHeaderDelta: boolean
  lastHeaderSample?: { head: number; headTimeMs: number }
  initialWallSample?: { head: number; at: number }
  wallSamples: Array<{ head: number; at: number }>
}

function createDurationEstimator(initialUrlMs: { video?: number; audio?: number }) {
  const makeState = (urlMs?: number): TrackEstimatorState => ({
    currentMs: urlMs ?? DEFAULT_SEGMENT_MS,
    hasUrlDuration: urlMs !== undefined,
    hasHeaderDelta: false,
    wallSamples: [],
  })
  const tracks: Record<TrackKind, TrackEstimatorState> = {
    video: makeState(initialUrlMs.video),
    audio: makeState(initialUrlMs.audio),
  }

  return {
    observe(track: TrackKind, head: number, observedAt: number, headTimeMs?: number): void {
      const state = tracks[track]
      if (headTimeMs !== undefined) {
        if (!state.lastHeaderSample) {
          state.lastHeaderSample = { head, headTimeMs }
          if (!state.hasUrlDuration && !state.hasHeaderDelta) {
            const ratio = head > 0 ? headTimeMs / head : headTimeMs
            if (ratio >= MIN_SEGMENT_MS && ratio <= MAX_SEGMENT_MS) state.currentMs = Math.round(ratio)
          }
        } else if (head > state.lastHeaderSample.head && headTimeMs > state.lastHeaderSample.headTimeMs) {
          const delta = (headTimeMs - state.lastHeaderSample.headTimeMs) / (head - state.lastHeaderSample.head)
          state.lastHeaderSample = { head, headTimeMs }
          if (delta >= MIN_SEGMENT_MS && delta <= MAX_SEGMENT_MS) {
            state.currentMs = Math.round(delta)
            state.hasHeaderDelta = true
          }
        }
      }
      if (state.hasHeaderDelta || state.hasUrlDuration) return
      if (!state.initialWallSample) {
        state.initialWallSample = { head, at: observedAt }
        return
      }
      const previousHead = state.wallSamples.length > 0 ? state.wallSamples.at(-1)!.head : state.initialWallSample.head
      if (head <= previousHead) return
      if (state.wallSamples.length === 0) {
        if (head - state.initialWallSample.head >= 2) {
          const elapsed = observedAt - state.initialWallSample.at
          if (elapsed >= MIN_SEGMENT_MS) {
            const candidate = elapsed / (head - state.initialWallSample.head)
            if (candidate >= MIN_SEGMENT_MS && candidate <= MAX_SEGMENT_MS) state.currentMs = Math.round(candidate)
          }
        }
        state.wallSamples.push({ head, at: observedAt })
        return
      }
      state.wallSamples.push({ head, at: observedAt })
      if (state.wallSamples.length > 6) state.wallSamples.shift()
      const oldest = state.wallSamples[0]!
      const elapsed = observedAt - oldest.at
      const advanced = head - oldest.head
      if (advanced > 0 && elapsed >= MIN_SEGMENT_MS) {
        const candidate = elapsed / advanced
        if (candidate >= MIN_SEGMENT_MS && candidate <= MAX_SEGMENT_MS) state.currentMs = Math.round(candidate)
      }
    },
    durationMs(track: TrackKind): number { return tracks[track].currentMs },
    initialBehindHead(): number {
      return Math.max(behindHeadFor(tracks.video.currentMs), behindHeadFor(tracks.audio.currentMs))
    },
  }
}

function requireMediaUrl(raw: string | URL | Request): URL {
  let url: URL
  try { url = new URL(raw instanceof Request ? raw.url : raw) } catch { throw new AdaptivePullError('adaptive-unsafe-url') }
  if (url.protocol !== 'https:' || url.port || url.username || url.password
    || !url.hostname.toLowerCase().endsWith('.googlevideo.com') || /[\r\n\0]/.test(String(raw))) {
    throw new AdaptivePullError('adaptive-unsafe-url')
  }
  return url
}

function abortError(): AdaptivePullError { return new AdaptivePullError('adaptive-aborted') }

function abortable<T>(task: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = () => { reject(abortError()) }
    task.then(resolve, reject).finally(() => { signal.removeEventListener('abort', onAbort) })
    if (signal.aborted) { reject(abortError()); return }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(abortError()); return }
    const onAbort = () => { clearTimeout(timer); reject(abortError()) }
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve() }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

class BudgetDeferError extends Error {
  constructor() {
    super('budget-deferred')
    this.name = 'BudgetDeferError'
  }
}

type BytePriority = 'required' | 'speculative'
type PriorityRef = {
  readonly current: BytePriority
  promote(): void
  onPromote(listener: () => void): () => void
}
function createPriorityRef(initial: BytePriority): PriorityRef {
  let current: BytePriority = initial
  const listeners = new Set<() => void>()
  return {
    get current() { return current },
    promote() {
      if (current === 'required') return
      current = 'required'
      for (const listener of [...listeners]) {
        listeners.delete(listener)
        listener()
      }
    },
    onPromote(listener: () => void) {
      if (current === 'required') return () => {}
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

type SpeculativeClaim = { reclaim(): Promise<void> }
type AcquireOptions = { readReserve?: boolean; selfReadReserve?: boolean }
type ByteBudget = {
  acquire(delta: number, priority: PriorityRef, signal: AbortSignal, opts?: AcquireOptions): Promise<void>
  acquireUpTo(minBytes: number, maxBytes: number, priority: PriorityRef, signal: AbortSignal, opts?: AcquireOptions): Promise<number>
  release(amount: number): void
  finishReadReserve(): void
  registerSpeculative(claim: SpeculativeClaim): () => void
  canStartSpeculative(): boolean
}

const BYOB_READ_QUANTUM = 64 * 1024

function parseContentLength(headers: Headers): number | undefined | 'invalid' {
  const raw = headers.get('content-length')
  if (raw === null) return undefined
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return 'invalid'
  const value = Number(trimmed)
  if (!Number.isSafeInteger(value) || value <= 0) return 'invalid'
  return value
}

async function readBounded(
  response: Response,
  limit: number,
  signal: AbortSignal,
  idleTimeoutMs = 0,
  budget?: ByteBudget,
  priority: PriorityRef = createPriorityRef('required'),
  onPreempt?: () => void,
): Promise<{ chunks: Buffer[]; bytes: number; release: () => void }> {
  if (response.headers.get('content-range') !== null) {
    void response.body?.cancel().catch(() => {})
    throw new AdaptivePullError('adaptive-request-failed', response.status)
  }
  const expectedSize = parseContentLength(response.headers)
  if (expectedSize === 'invalid') {
    void response.body?.cancel().catch(() => {})
    throw new AdaptivePullError('adaptive-request-failed', response.status)
  }
  if (expectedSize !== undefined && expectedSize > limit) {
    void response.body?.cancel().catch(() => {})
    throw new AdaptivePullError('adaptive-segment-too-large')
  }
  const body = response.body
  if (!body) throw new AdaptivePullError('adaptive-request-failed')

  let byobReader: ReadableStreamBYOBReader
  try {
    byobReader = body.getReader({ mode: 'byob' })
  } catch {
    // Reject non-BYOB streams before calling read(): default readers can allocate arbitrary backing buffers
    // before resolving and cannot uphold the shared maxTotalInflightBytes hard cap.
    void body.cancel().catch(() => {})
    throw new AdaptivePullError('adaptive-request-failed')
  }

  let heldBytes = 0
  let readReserveActive = false
  let preempted = false
  const preemptCtrl = new AbortController()
  const readSignal = AbortSignal.any([signal, preemptCtrl.signal])
  let resolveSettled!: () => void
  const settled = new Promise<void>(resolve => { resolveSettled = resolve })
  const endReadReserve = () => {
    if (!readReserveActive) return
    readReserveActive = false
    budget?.finishReadReserve()
  }
  const releaseHeld = () => {
    endReadReserve()
    if (heldBytes <= 0) return
    const amount = heldBytes
    heldBytes = 0
    budget?.release(amount)
  }
  let unregisterClaim: (() => void) | undefined
  let unregisterPromote: (() => void) | undefined
  if (priority.current === 'speculative' && budget) {
    unregisterClaim = budget.registerSpeculative({
      reclaim() {
        if (priority.current === 'required') return Promise.resolve()
        preempted = true
        preemptCtrl.abort()
        onPreempt?.()
        return settled
      },
    })
    unregisterPromote = priority.onPromote(() => {
      unregisterClaim?.()
      unregisterClaim = undefined
    })
  }
  const clearClaim = () => {
    unregisterPromote?.()
    unregisterPromote = undefined
    unregisterClaim?.()
    unregisterClaim = undefined
  }

  const chunks: Uint8Array[] = []
  let bytes = 0
  let readerClosed = false
  const closeReader = () => {
    if (readerClosed) return
    readerClosed = true
    void byobReader.cancel().catch(() => {})
    byobReader.releaseLock()
  }
  const raceIdle = async <T>(step: Promise<T>): Promise<T> => {
    let idleTimer: ReturnType<typeof setTimeout> | undefined
    const guarded = idleTimeoutMs > 0
      ? Promise.race([
        step,
        new Promise<never>((_resolve, reject) => {
          idleTimer = setTimeout(() => reject(new AdaptivePullError('adaptive-request-failed')), idleTimeoutMs)
        }),
      ])
      : step
    try { return await abortable(guarded, readSignal) }
    finally { if (idleTimer !== undefined) clearTimeout(idleTimer) }
  }

  try {
    if (expectedSize !== undefined) {
      // Reserve full known Content-Length BEFORE reading any byte, then read directly into one
      // unpooled ArrayBuffer (NEVER Buffer.allocUnsafe's shared slab pool, which BYOB would detach).
      await budget?.acquire(expectedSize, priority, readSignal)
      if (preempted) { budget?.release(expectedSize); throw new BudgetDeferError() }
      heldBytes = expectedSize
      let backing = new ArrayBuffer(expectedSize)
      while (bytes < expectedSize) {
        if (preempted) throw new BudgetDeferError()
        const view = new Uint8Array(backing, bytes, expectedSize - bytes)
        const step = await raceIdle(byobReader.read(view))
        if (preempted) throw new BudgetDeferError()
        if (step.value) backing = step.value.buffer as ArrayBuffer
        if (step.done) break
        bytes += step.value.byteLength
      }
      if (preempted) throw new BudgetDeferError()
      if (bytes !== expectedSize) throw new AdaptivePullError('adaptive-request-failed')
      // Always verify EOF beyond Content-Length strictly within budget; never skip validation when budget is full.
      await budget?.acquire(1, priority, readSignal)
      if (preempted) { budget?.release(1); throw new BudgetDeferError() }
      try {
        const trailing = await raceIdle(byobReader.read(new Uint8Array(1)))
        if (!trailing.done && trailing.value.byteLength > 0) throw new AdaptivePullError('adaptive-request-failed')
      } finally {
        budget?.release(1)
      }
      clearClaim()
      closeReader()
      const buffers = [Buffer.from(backing, 0, expectedSize)]
      return { chunks: buffers, bytes: expectedSize, release: () => { buffers.length = 0; releaseHeld() } }
    }
    // Unknown-length BYOB stream: reserve each bounded read view BEFORE reading so live memory never exceeds budget.
    while (true) {
      if (preempted) throw new BudgetDeferError()
      const remaining = limit - bytes
      if (remaining <= 0) {
        await budget?.acquire(1, priority, readSignal)
        if (preempted) { budget?.release(1); throw new BudgetDeferError() }
        try {
          const extra = await raceIdle(byobReader.read(new Uint8Array(1)))
          if (!extra.done && extra.value.byteLength > 0) throw new AdaptivePullError('adaptive-segment-too-large')
        } finally {
          budget?.release(1)
        }
        break
      }
      const desired = Math.min(BYOB_READ_QUANTUM, remaining)
      // Reserve BOTH the BYOB view and worst-case shrink-copy headroom (quantum + (quantum - 1) = 2 * quantum - 1)
      // BEFORE reading: V8's ArrayBuffer.prototype.transfer(readLen) allocates and copies before detaching the old buffer.
      const maxReserve = desired > 1 ? desired * 2 - 1 : 1
      const reserved = budget
        ? await budget.acquireUpTo(1, maxReserve, priority, readSignal, { readReserve: true })
        : desired
      if (preempted) { budget?.release(reserved); budget?.finishReadReserve(); throw new BudgetDeferError() }
      const quantum = budget ? Math.min(desired, Math.floor((reserved + 1) / 2)) : desired
      const readBudget = budget ? (quantum > 1 ? quantum * 2 - 1 : 1) : quantum
      if (budget && reserved > readBudget) {
        budget.release(reserved - readBudget)
      }
      heldBytes += readBudget
      readReserveActive = true
      const step = await raceIdle(byobReader.read(new Uint8Array(quantum)))
      if (preempted) throw new BudgetDeferError()
      if (step.done) {
        heldBytes -= readBudget
        budget?.release(readBudget)
        endReadReserve()
        break
      }
      const readLen = step.value.byteLength
      let ownedChunk = step.value
      if (readLen > 0 && readLen < quantum) {
        // Transient shrink peak (quantum + readLen <= 2 * quantum - 1) is already reserved inside readBudget.
        const buf = step.value.buffer as ArrayBuffer & { transfer?: (newByteLength?: number) => ArrayBuffer }
        if (step.value.byteOffset === 0 && typeof buf.transfer === 'function') {
          ownedChunk = new Uint8Array(buf.transfer(readLen))
        } else {
          const exact = new Uint8Array(new ArrayBuffer(readLen))
          exact.set(step.value)
          ownedChunk = exact
        }
      }
      const unused = readBudget - readLen
      if (unused > 0) {
        heldBytes -= unused
        budget?.release(unused)
      }
      endReadReserve()
      if (readLen > 0) {
        bytes += readLen
        chunks.push(ownedChunk)
      }
    }
    if (preempted) throw new BudgetDeferError()
    if (bytes === 0) throw new AdaptivePullError('adaptive-request-failed')
    // Zero-copy wrap each exact-sized unpooled BYOB chunk instead of allocating a 2x concatenation copy.
    // The caller writes chunks sequentially ONLY after full-segment EOF validation completes.
    const buffers = chunks.map(part => Buffer.from(part.buffer, part.byteOffset, part.byteLength))
    chunks.length = 0
    clearClaim()
    closeReader()
    return { chunks: buffers, bytes, release: () => { buffers.length = 0; releaseHeld() } }
  } catch (error) {
    clearClaim()
    chunks.length = 0
    closeReader()
    releaseHeld()
    if (preempted) throw new BudgetDeferError()
    throw error
  } finally {
    closeReader()
    endReadReserve()
    resolveSettled()
  }
}

/** Wait for both the write callback and drain before requesting the next sq. */
function writeBytes(stream: Writable, bytes: Buffer, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    let accepted: boolean | undefined
    let drained = false
    let completed = false
    const cleanup = () => {
      stream.removeListener('drain', onDrain)
      stream.removeListener('close', onClose)
      signal.removeEventListener('abort', onAbort)
    }
    const fail = (error: AdaptivePullError) => { cleanup(); reject(error) }
    const check = () => { if (completed && (accepted || drained)) { cleanup(); resolve() } }
    const onDrain = () => { drained = true; check() }
    const onClose = () => { fail(new AdaptivePullError('adaptive-pipe-failed')) }
    const onAbort = () => { fail(abortError()) }
    if (signal.aborted) { reject(abortError()); return }
    if (stream.destroyed || stream.writableEnded) { reject(new AdaptivePullError('adaptive-pipe-failed')); return }
    stream.on('drain', onDrain)
    stream.once('close', onClose)
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      accepted = stream.write(bytes, error => {
        if (error) fail(new AdaptivePullError('adaptive-pipe-failed'))
        else { completed = true; check() }
      })
      check()
    } catch { fail(new AdaptivePullError('adaptive-pipe-failed')) }
  })
}

async function writeChunks(stream: Writable, chunks: readonly Buffer[], signal: AbortSignal): Promise<void> {
  for (const chunk of chunks) {
    if (chunk.byteLength === 0) continue
    await writeBytes(stream, chunk, signal)
  }
}

/**
 * Byte-concatenate each elementary stream into its own mux pipe. A failed segment
 * never advances sq: the owner re-resolves both URLs and starts a discontinuity.
 */
export async function pullAdaptive(source: AdaptiveSource, options: AdaptivePullOptions): Promise<void> {
  requireMediaUrl(source.videoUrl)
  requireMediaUrl(source.audioUrl)
  const configuredTimeoutMs = options.network?.media?.requestTimeoutMs
  const timeoutMs = options.requestTimeoutMs ?? (configuredTimeoutMs && configuredTimeoutMs > 0 ? configuredTimeoutMs : policy.requestTimeoutMs)
  const configuredRetries = options.network?.media?.reconnectAttempts
  const maxAttempts = configuredRetries && configuredRetries > 0 ? Math.min(configuredRetries, 6) : MAX_ATTEMPTS
  const maxBytes = options.maxSegmentBytes ?? 32 * 1024 * 1024
  const maxTotalInflightBytes = options.maxTotalInflightBytes ?? Math.max(maxBytes, DEFAULT_MAX_TOTAL_INFLIGHT_BYTES)
  const headersTimeoutMs = options.headersTimeoutMs
    ?? (timeoutMs > DEFAULT_HEADERS_TIMEOUT_MS ? DEFAULT_HEADERS_TIMEOUT_MS : 0)
  const bodyIdleTimeoutMs = options.bodyIdleTimeoutMs
    ?? (timeoutMs > DEFAULT_BODY_IDLE_TIMEOUT_MS ? DEFAULT_BODY_IDLE_TIMEOUT_MS : 0)
  const hedgeDelayMs = options.hedgeDelayMs
    ?? (timeoutMs >= DEFAULT_BODY_IDLE_TIMEOUT_MS ? DEFAULT_HEDGE_DELAY_MS : 0)
  const prefetchCount = options.prefetch === undefined
    ? DEFAULT_PREFETCH_AHEAD
    : Math.max(0, Math.min(MAX_PREFETCH_AHEAD, Math.floor(options.prefetch)))
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 2_147_483_647
    || !Number.isSafeInteger(headersTimeoutMs) || headersTimeoutMs < 0 || headersTimeoutMs > 2_147_483_647
    || !Number.isSafeInteger(bodyIdleTimeoutMs) || bodyIdleTimeoutMs < 0 || bodyIdleTimeoutMs > 2_147_483_647
    || !Number.isSafeInteger(hedgeDelayMs) || hedgeDelayMs < 0 || hedgeDelayMs > 2_147_483_647
    || !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 128 * 1024 * 1024
    || !Number.isSafeInteger(maxTotalInflightBytes) || maxTotalInflightBytes < 1 || maxTotalInflightBytes > MAX_TOTAL_INFLIGHT_BYTES_CEILING) {
    throw new AdaptivePullError('adaptive-request-failed')
  }
  const effectiveMaxSegmentBytes = Math.min(maxBytes, maxTotalInflightBytes)
  const prefetchBudgetLimit = Math.floor(maxTotalInflightBytes * 0.75)
  const speculativeClaims = new Set<SpeculativeClaim>()
  const budgetWaiters = new Set<() => void>()
  let inflightBytes = 0
  let reclaimingCount = 0
  let activeReadReserves = 0
  const notifyBudgetWaiters = (): void => {
    if (budgetWaiters.size === 0) return
    for (const wake of [...budgetWaiters]) {
      budgetWaiters.delete(wake)
      wake()
    }
  }
  const waitForBudgetChange = (waitSignal: AbortSignal): Promise<void> =>
    new Promise((resolve, reject) => {
      if (waitSignal.aborted) { reject(abortError()); return }
      const onWake = () => {
        waitSignal.removeEventListener('abort', onAbort)
        resolve()
      }
      const onAbort = () => {
        budgetWaiters.delete(onWake)
        reject(abortError())
      }
      budgetWaiters.add(onWake)
      waitSignal.addEventListener('abort', onAbort, { once: true })
    })
  const byteBudget: ByteBudget = {
    async acquire(delta: number, priority: PriorityRef, waitSignal: AbortSignal, opts?: AcquireOptions) {
      if (delta <= 0) return
      const otherReadReserves = () => activeReadReserves - (opts?.selfReadReserve ? 1 : 0)
      while (inflightBytes + delta > maxTotalInflightBytes) {
        if (waitSignal.aborted) throw abortError()
        if (priority.current === 'speculative') {
          throw new BudgetDeferError()
        }
        if (speculativeClaims.size > 0) {
          const nextClaim = speculativeClaims.values().next().value
          if (!nextClaim) continue
          speculativeClaims.delete(nextClaim)
          reclaimingCount++
          try {
            // Wait for the preempted holder to drop its buffer references and release its bytes
            // BEFORE granting new bytes to the required segment, preserving the strict live peak cap.
            await abortable(Promise.resolve().then(() => nextClaim.reclaim()).catch(() => {}), waitSignal)
          } finally {
            reclaimingCount--
            notifyBudgetWaiters()
          }
          continue
        }
        // If another track is currently awaiting a speculative reclaim or draining a bounded
        // unknown-length read reserve, wait cancelably for budget to settle before declaring OOM.
        if (reclaimingCount > 0 || otherReadReserves() > 0) {
          await waitForBudgetChange(waitSignal)
          continue
        }
        throw new AdaptivePullError('adaptive-segment-too-large')
      }
      if (waitSignal.aborted) throw abortError()
      inflightBytes += delta
      if (opts?.readReserve) activeReadReserves++
    },
    async acquireUpTo(minBytes: number, maxBytes: number, priority: PriorityRef, waitSignal: AbortSignal, opts?: AcquireOptions) {
      if (maxBytes <= 0) return 0
      const requiredMin = Math.max(1, Math.min(minBytes, maxBytes))
      const otherReadReserves = () => activeReadReserves - (opts?.selfReadReserve ? 1 : 0)
      while (maxTotalInflightBytes - inflightBytes < requiredMin) {
        if (waitSignal.aborted) throw abortError()
        if (priority.current === 'speculative') {
          throw new BudgetDeferError()
        }
        if (speculativeClaims.size > 0) {
          const nextClaim = speculativeClaims.values().next().value
          if (!nextClaim) continue
          speculativeClaims.delete(nextClaim)
          reclaimingCount++
          try {
            await abortable(Promise.resolve().then(() => nextClaim.reclaim()).catch(() => {}), waitSignal)
          } finally {
            reclaimingCount--
            notifyBudgetWaiters()
          }
          continue
        }
        if (reclaimingCount > 0 || otherReadReserves() > 0) {
          await waitForBudgetChange(waitSignal)
          continue
        }
        throw new AdaptivePullError('adaptive-segment-too-large')
      }
      if (waitSignal.aborted) throw abortError()
      const granted = Math.min(maxBytes, maxTotalInflightBytes - inflightBytes)
      inflightBytes += granted
      if (opts?.readReserve) activeReadReserves++
      return granted
    },
    release(amount: number) {
      if (amount <= 0) return
      inflightBytes = Math.max(0, inflightBytes - amount)
      notifyBudgetWaiters()
    },
    finishReadReserve() {
      if (activeReadReserves <= 0) return
      activeReadReserves--
      notifyBudgetWaiters()
    },
    registerSpeculative(claim: SpeculativeClaim): () => void {
      speculativeClaims.add(claim)
      return () => { speculativeClaims.delete(claim) }
    },
    canStartSpeculative(): boolean {
      return inflightBytes < prefetchBudgetLimit
    },
  }
  const dispatcherPool = options.fetchImpl ? undefined : new PinnedDispatcherPool({ connections: 8, allowH2: true })
  const controller = new AbortController()
  const signal = AbortSignal.any([controller.signal, options.signal, ...(options.network?.signal ? [options.network.signal] : [])])
  const now = options.now ?? Date.now
  const wait = options.sleep ?? sleep
  const doFetch = options.fetchImpl ?? fetch
  // safeFetch rechecks DNS and the allowlist for every redirect; this wrapper also
  // refuses cleartext, credentials and nonstandard ports on every validated hop.
  const checkedFetch: typeof fetch = (input, init) => {
    if (init?.signal?.aborted) return Promise.reject(abortError())
    return doFetch(requireMediaUrl(input), init)
  }

  let activeVideoUrl = source.videoUrl
  let activeAudioUrl = source.audioUrl
  let activeExpireMs = (() => {
    const times = [parseUrlExpireMs(source.videoUrl), parseUrlExpireMs(source.audioUrl)].filter((v): v is number => v !== undefined)
    return times.length ? Math.min(...times) : undefined
  })()
  let refreshInflight: Promise<void> | undefined
  let lastRefreshAttemptAt = 0
  const maybeRefreshSource = (): void => {
    if (!options.refreshSource || activeExpireMs === undefined || refreshInflight || signal.aborted) return
    const current = now()
    if (activeExpireMs - current > EXPIRE_REFRESH_LEAD_MS) return
    if (lastRefreshAttemptAt > 0 && current - lastRefreshAttemptAt < EXPIRE_REFRESH_COOLDOWN_MS) return
    lastRefreshAttemptAt = current
    refreshInflight = Promise.resolve().then(() => options.refreshSource!(signal)).then(refreshed => {
      if (!refreshed || signal.aborted || refreshed.videoContainer !== source.videoContainer) return
      requireMediaUrl(refreshed.videoUrl)
      requireMediaUrl(refreshed.audioUrl)
      activeVideoUrl = refreshed.videoUrl
      activeAudioUrl = refreshed.audioUrl
      const times = [parseUrlExpireMs(refreshed.videoUrl), parseUrlExpireMs(refreshed.audioUrl)].filter((v): v is number => v !== undefined)
      activeExpireMs = times.length ? Math.min(...times) : undefined
    }).catch(() => { /* Keep pulling with the current signed URLs until expiry forces reconnect. */ })
      .finally(() => { refreshInflight = undefined })
  }

  const estimator = createDurationEstimator({
    video: parseUrlDurationMs(source.videoUrl),
    audio: parseUrlDurationMs(source.audioUrl),
  })

  const noopRelease = () => {}
  type SegmentResult = { head: number; chunks: Buffer[]; bytes: number; observedAt: number; release: () => void }
  type AttemptOutcome =
    | { kind: 'ok'; result: SegmentResult }
    | { kind: 'pending'; headersAt: number }
    | { kind: 'evicted'; head: number }
  type FetchOutcome =
    | { kind: 'ok'; result: SegmentResult }
    | { kind: 'evicted'; head: number }

  const fetchSegment = async (
    getBase: () => string,
    sq: number,
    track: TrackKind,
    cfg: { probe?: boolean; allowHedge?: boolean; detectEvicted?: boolean; priority?: PriorityRef; extraSignal?: AbortSignal } = {},
  ): Promise<FetchOutcome> => {
    const probe = Boolean(cfg.probe)
    const allowHedge = Boolean(cfg.allowHedge)
    const detectEvicted = Boolean(cfg.detectEvicted)
    const priority: PriorityRef = cfg.priority ?? createPriorityRef('required')
    const taskSignal = cfg.extraSignal ? AbortSignal.any([signal, cfg.extraSignal]) : signal
    let attempt = 0
    let pendingStartedAt: number | undefined
    let pendingPolls = 0
    let evictedConfirmations = 0
    while (attempt < maxAttempts) {
      if (taskSignal.aborted) throw priority.current === 'speculative' && cfg.extraSignal?.aborted && !signal.aborted ? new BudgetDeferError() : abortError()
      if (!probe) maybeRefreshSource()
      const url = requireMediaUrl(getBase())
      url.searchParams.set('sq', String(sq))
      const request = new AbortController()
      const requestSignal = AbortSignal.any([taskSignal, request.signal])
      const timer = timeoutMs > 0 ? setTimeout(() => { request.abort() }, timeoutMs) : undefined
      let notPublishedDelayMs: number | undefined
      let pendingExhausted = false
      const runSingleAttempt = async (
        usePool: boolean,
        attemptSignal: AbortSignal,
        attemptPriority: PriorityRef,
        onAttemptPreempt?: () => void,
      ): Promise<AttemptOutcome> => {
        const startedAt = now()
        const headersAbort = new AbortController()
        const fetchSignal = headersTimeoutMs > 0 ? AbortSignal.any([attemptSignal, headersAbort.signal]) : attemptSignal
        const headersTimer = headersTimeoutMs > 0 ? setTimeout(() => { headersAbort.abort() }, headersTimeoutMs) : undefined
        let response: Response
        try {
          const fetched = await safeFetch(url.toString(), policy, {
            fetchImpl: checkedFetch, network: options.network, resolve: options.resolve, signal: fetchSignal,
            headers: { Accept: '*/*' },
            // Share one per-session pool across video/audio tracks on the same googlevideo origin.
            ...(dispatcherPool && usePool ? { dispatcherPool, connectionScope: 'adaptive' } : {}),
          })
          response = fetched.response
        } finally {
          if (headersTimer !== undefined) clearTimeout(headersTimer)
        }
        const headersAt = now()
        if (response.status === 403 || response.status === 410) {
          void response.body?.cancel().catch(() => {})
          throw new AdaptivePullError('adaptive-expired', response.status)
        }
        const rawHead = response.headers.get('x-head-seqnum')
        const head = Number(rawHead)
        const validHead = rawHead !== null && /^\d+$/.test(rawHead) && Number.isSafeInteger(head)
        const headTimeMs = parseHeadTimeMillis(response.headers)
        if (validHead) estimator.observe(track, head, headersAt, headTimeMs)
        // Discovery needs only headers, including when an old sq=0 was evicted.
        // Cancel the unused historical body rather than downloading a full segment.
        if (probe && (response.ok || response.status === 404) && validHead) {
          void response.body?.cancel().catch(() => {})
          return { kind: 'ok', result: { head, chunks: [], bytes: 0, observedAt: startedAt, release: noopRelease } }
        }
        // A 404 with sq > advertised head means the segment is not published yet.
        // Return a pure pending signal so a hedged race never aborts a sibling download in progress.
        if (response.status === 404 && validHead && sq > head) {
          void response.body?.cancel().catch(() => {})
          return { kind: 'pending', headersAt }
        }
        // Before any byte is written, a 404 with sq <= head may indicate an evicted past segment on a skewed track.
        if (detectEvicted && response.status === 404 && validHead && sq <= head) {
          void response.body?.cancel().catch(() => {})
          return { kind: 'evicted', head }
        }
        // Full media segments require HTTP 200 OK; reject partial 206 or other non-200 responses.
        if (response.status !== 200) {
          void response.body?.cancel().catch(() => {})
          throw new AdaptivePullError('adaptive-request-failed', response.status)
        }
        if (!validHead) {
          void response.body?.cancel().catch(() => {})
          throw new AdaptivePullError('adaptive-invalid-head')
        }
        const read = await readBounded(
          response,
          effectiveMaxSegmentBytes,
          attemptSignal,
          bodyIdleTimeoutMs,
          byteBudget,
          attemptPriority,
          onAttemptPreempt,
        )
        return { kind: 'ok', result: { head, chunks: read.chunks, bytes: read.bytes, observedAt: startedAt, release: read.release } }
      }
      const isTerminalError = (error: unknown): boolean => {
        if (error instanceof BudgetDeferError) return false
        if (error instanceof AdaptivePullError) {
          return error.code !== 'adaptive-request-failed' && error.code !== 'adaptive-aborted'
        }
        if (error instanceof ProxyError && error.reason === 'dns-failed' && error.transient) return false
        return Boolean(error && typeof error === 'object' && 'reason' in error)
      }
      const runWithOptionalHedge = (): Promise<AttemptOutcome> => {
        return new Promise<AttemptOutcome>((resolve, reject) => {
          const primaryCtrl = new AbortController()
          const backupCtrl = new AbortController()
          let settled = false
          let primaryDone = false
          let backupStarted = false
          let backupDone = false
          let firstError: unknown
          let pendingOutcome: Extract<AttemptOutcome, { kind: 'pending' }> | undefined
          let hedgeTimer: ReturnType<typeof setTimeout> | undefined
          const cleanupListeners = () => {
            if (hedgeTimer !== undefined) clearTimeout(hedgeTimer)
            taskSignal.removeEventListener('abort', onExternalAbort)
            request.signal.removeEventListener('abort', onRoundTimeout)
          }
          const finishResolve = (value: AttemptOutcome, winner?: 'primary' | 'backup') => {
            if (settled) {
              if (value.kind === 'ok') value.result.release()
              return
            }
            settled = true
            cleanupListeners()
            if (winner !== 'primary') primaryCtrl.abort()
            if (winner !== 'backup') backupCtrl.abort()
            resolve(value)
          }
          const finishReject = (error: unknown) => {
            if (settled) return
            settled = true
            cleanupListeners()
            primaryCtrl.abort()
            backupCtrl.abort()
            reject(error)
          }
          const settleIfFinished = () => {
            if (!primaryDone || (backupStarted && !backupDone)) return
            if (pendingOutcome) finishResolve(pendingOutcome)
            else finishReject(firstError ?? new AdaptivePullError('adaptive-request-failed'))
          }
          const onOutcome = (leg: 'primary' | 'backup', outcome: AttemptOutcome) => {
            if (settled) {
              if (outcome.kind === 'ok') outcome.result.release()
              return
            }
            // Only complete segment bytes settle immediately and cancel the sibling connection.
            if (outcome.kind === 'ok') { finishResolve(outcome, leg); return }
            if (outcome.kind === 'evicted') { finishResolve(outcome, leg); return }
            if (leg === 'primary') primaryDone = true
            else backupDone = true
            pendingOutcome = pendingOutcome
              ? { kind: 'pending', headersAt: Math.max(pendingOutcome.headersAt, outcome.headersAt) }
              : outcome
            settleIfFinished()
          }
          const onError = (leg: 'primary' | 'backup', error: unknown) => {
            if (settled) return
            if (leg === 'primary') primaryDone = true
            else backupDone = true
            if (isTerminalError(error)) { finishReject(error); return }
            if (!(error instanceof BudgetDeferError) || leg === 'primary') {
              firstError ??= error
            }
            settleIfFinished()
          }
          const onExternalAbort = () => finishReject(
            priority.current === 'speculative' && cfg.extraSignal?.aborted && !signal.aborted ? new BudgetDeferError() : abortError(),
          )
          // Distinguish per-round timeout from external cancellation: if one leg already
          // confirmed future 404 (pending) while the sibling hung until round timeout,
          // preserve the pending outcome and abort the hung leg instead of burning retry budget.
          const onRoundTimeout = () => {
            if (settled) return
            if (pendingOutcome) finishResolve(pendingOutcome)
            else finishReject(abortError())
          }
          if (taskSignal.aborted) { onExternalAbort(); return }
          if (request.signal.aborted) { onRoundTimeout(); return }
          taskSignal.addEventListener('abort', onExternalAbort, { once: true })
          request.signal.addEventListener('abort', onRoundTimeout, { once: true })
          const launchBackup = () => {
            if (settled || backupStarted || requestSignal.aborted) return
            // Skip launching a speculative backup leg when the shared byte budget is already saturated.
            if (inflightBytes >= maxTotalInflightBytes) return
            backupStarted = true
            void runSingleAttempt(false, AbortSignal.any([requestSignal, backupCtrl.signal]), createPriorityRef('speculative'), () => backupCtrl.abort()).then(
              outcome => onOutcome('backup', outcome),
              error => onError('backup', error),
            )
          }
          hedgeTimer = setTimeout(launchBackup, hedgeDelayMs)
          void runSingleAttempt(true, AbortSignal.any([requestSignal, primaryCtrl.signal]), priority, () => {
            if (priority.current === 'speculative') primaryCtrl.abort()
          }).then(
            outcome => onOutcome('primary', outcome),
            error => onError('primary', error),
          )
        })
      }
      try {
        const hedged = !probe && allowHedge && attempt === 0 && hedgeDelayMs > 0
        const attemptTask = hedged
          ? runWithOptionalHedge()
          : runSingleAttempt(attempt === 0, requestSignal, priority, () => {
              if (priority.current === 'speculative') request.abort()
            })
        const outcome = await abortable(attemptTask, hedged ? taskSignal : requestSignal).catch(error => {
          void attemptTask.then(late => { if (late.kind === 'ok') late.result.release() }, () => {})
          throw error
        })
        if (outcome.kind === 'ok') return outcome
        if (outcome.kind === 'evicted') {
          evictedConfirmations++
          // Require a bounded re-read on the same sq before treating an advertised segment as evicted,
          // preventing a transient edge-lag 404 from skipping readable initial segments.
          if (evictedConfirmations >= 2) return outcome
          notPublishedDelayMs = FIRST_RETRY_BACKOFF_MS
        } else {
          pendingStartedAt ??= outcome.headersAt
          const segmentMs = estimator.durationMs(track)
          const maxPendingWaitMs = Math.max(MIN_PENDING_WAIT_MS, segmentMs * 3)
          const pollMs = Math.min(MAX_PENDING_POLL_MS, Math.max(MIN_PENDING_POLL_MS, Math.round(segmentMs / 4)))
          if (pendingPolls < MAX_PENDING_POLLS && outcome.headersAt - pendingStartedAt < maxPendingWaitMs) {
            pendingPolls++
            attempt = 0
            notPublishedDelayMs = pollMs
          } else {
            pendingExhausted = true
            throw new AdaptivePullError('adaptive-request-failed', 404)
          }
        }
      } catch (error) {
        if (error instanceof BudgetDeferError) throw error
        if (priority.current === 'speculative' && cfg.extraSignal?.aborted && !signal.aborted) throw new BudgetDeferError()
        if (error instanceof StreamFailureError && attempt === maxAttempts - 1) throw error
        if (signal.aborted) throw abortError()
        if (error instanceof ProxyError && error.reason === 'dns-failed' && error.transient) {
          if (attempt === maxAttempts - 1) throw new StreamFailureError(classifyNetworkFailure(error, 'connect'))
          attempt++
        } else {
          const safe = error instanceof AdaptivePullError ? error : new AdaptivePullError(
            error && typeof error === 'object' && 'reason' in error ? 'adaptive-unsafe-url' : 'adaptive-request-failed',
          )
          if (pendingExhausted || (safe.code !== 'adaptive-request-failed' && safe.code !== 'adaptive-aborted')) throw safe
          if (attempt === maxAttempts - 1) {
            if (!(error instanceof AdaptivePullError) && !(error instanceof StreamFailureError) && !request.signal.aborted) {
              const classified = classifyNetworkFailure(error, 'resolve')
              if (classified.stage !== 'resolve' || classified.code !== 'source-resolve-failed') {
                throw new StreamFailureError(classified)
              }
            }
            throw new AdaptivePullError('adaptive-request-failed', safe.status)
          }
          attempt++
        }
      } finally { clearTimeout(timer) }
      const retryDelayMs = attempt === 1 ? FIRST_RETRY_BACKOFF_MS : Math.min(attempt, 6) * 350
      try {
        await wait(notPublishedDelayMs ?? retryDelayMs, taskSignal)
      } catch (error) {
        if (priority.current === 'speculative' && cfg.extraSignal?.aborted && !signal.aborted) throw new BudgetDeferError()
        throw error
      }
    }
    throw new AdaptivePullError('adaptive-request-failed')
  }

  const segment = async (
    getBase: () => string,
    sq: number,
    track: TrackKind,
    probe = false,
    allowHedge = false,
    priority: PriorityRef = createPriorityRef('required'),
    extraSignal?: AbortSignal,
  ): Promise<SegmentResult> => {
    const outcome = await fetchSegment(getBase, sq, track, { probe, allowHedge, detectEvicted: false, priority, extraSignal })
    if (outcome.kind === 'ok') return outcome.result
    throw new AdaptivePullError('adaptive-request-failed', 404)
  }

  let rejectPipe: (error: AdaptivePullError) => void = () => {}
  const pipeFailure = new Promise<never>((_resolve, reject) => { rejectPipe = reject })
  const onPipeError = () => { rejectPipe(new AdaptivePullError('adaptive-pipe-failed')) }
  options.video.on('error', onPipeError)
  options.audio.on('error', onPipeError)
  let production: Promise<void> | undefined
  try {
    production = (async () => {
      const probeBoth = async (): Promise<[SegmentResult, SegmentResult]> => {
        const probeVideo = segment(() => activeVideoUrl, 0, 'video', true)
        const probeAudio = segment(() => activeAudioUrl, 0, 'audio', true)
        try {
          return await Promise.all([probeVideo, probeAudio])
        } catch (error) {
          controller.abort()
          await Promise.allSettled([probeVideo, probeAudio])
          throw error
        }
      }
      // Probe both elementary tracks in parallel (headers only) and start from their safe common head
      // so audio/video head skew never triggers initial 404s or adds an extra cold-start RTT.
      const [videoProbe, audioProbe] = await probeBoth()
      let videoHead = videoProbe.head
      let audioHead = audioProbe.head
      let commonHead = Math.min(videoHead, audioHead)
      options.progress?.({ track: 'probe', phase: 'received', sq: 0, head: commonHead, bytes: videoProbe.bytes + audioProbe.bytes })
      let start = Math.max(0, commonHead - estimator.initialBehindHead())
      let firstVideo: SegmentResult | undefined
      let firstAudio: SegmentResult | undefined
      let reprobes = 0
      const triedStarts = new Set<number>()
      let minCandidate = start
      // Verify a common readable starting sq on both tracks BEFORE writing a single byte to either pipe.
      // On normal streams this succeeds on step 0 with zero extra RTT; on large cross-track skew or edge-lag
      // on the advertised tip, perform a bounded search over readable overlap candidates without skipping steady-state sq.
      for (let alignStep = 0; alignStep < MAX_START_ALIGN_STEPS; alignStep++) {
        triedStarts.add(start)
        const vTask = fetchSegment(() => activeVideoUrl, start, 'video', { detectEvicted: true })
        const aTask = fetchSegment(() => activeAudioUrl, start, 'audio', { detectEvicted: true })
        let vOut: FetchOutcome
        let aOut: FetchOutcome
        try {
          [vOut, aOut] = await Promise.all([vTask, aTask])
        } catch (error) {
          controller.abort()
          const settled = await Promise.allSettled([vTask, aTask])
          for (const entry of settled) {
            if (entry.status === 'fulfilled' && entry.value.kind === 'ok') entry.value.result.release()
          }
          throw error
        }
        if (vOut.kind === 'ok' && aOut.kind === 'ok') {
          firstVideo = vOut.result
          firstAudio = aOut.result
          videoHead = Math.max(videoHead, firstVideo.head)
          audioHead = Math.max(audioHead, firstAudio.head)
          break
        }
        if (vOut.kind === 'ok') vOut.result.release()
        if (aOut.kind === 'ok') aOut.result.release()
        videoHead = Math.max(videoHead, vOut.kind === 'ok' ? vOut.result.head : vOut.head)
        audioHead = Math.max(audioHead, aOut.kind === 'ok' ? aOut.result.head : aOut.head)
        commonHead = Math.min(videoHead, audioHead)
        // A single-point 404 only excludes that candidate (via triedStarts); without an independent
        // eviction watermark, keep bounded descending overlap search across [minCandidate..commonHead].
        let nextCandidate: number | undefined
        if (commonHead >= minCandidate && !triedStarts.has(commonHead)) {
          nextCandidate = commonHead
        } else {
          for (let cand = commonHead - 1; cand >= minCandidate; cand--) {
            if (!triedStarts.has(cand)) {
              nextCandidate = cand
              break
            }
          }
        }
        if (nextCandidate !== undefined) {
          start = nextCandidate
          continue
        }
        if (reprobes < MAX_START_ALIGN_REPROBES) {
          reprobes++
          await wait(FIRST_RETRY_BACKOFF_MS, signal)
          const [vp2, ap2] = await probeBoth()
          videoHead = Math.max(videoHead, vp2.head)
          audioHead = Math.max(audioHead, ap2.head)
          const nextCommon = Math.min(videoHead, audioHead)
          if (nextCommon > commonHead && !triedStarts.has(nextCommon)) {
            commonHead = nextCommon
            start = nextCommon
            continue
          }
        }
        throw new AdaptivePullError('adaptive-request-failed', 404)
      }
      if (!firstVideo || !firstAudio) {
        firstVideo?.release()
        firstAudio?.release()
        throw new AdaptivePullError('adaptive-request-failed', 404)
      }
      const pull = async (
        getBase: () => string,
        output: Writable,
        track: TrackKind,
        initialHead: number,
        initialSegment: SegmentResult,
      ): Promise<void> => {
        let sq = start
        let knownHead = initialHead
        let warmed = false
        let pendingFirst: SegmentResult | undefined = initialSegment
        type PrefetchEntry = {
          promise: Promise<SegmentResult>
          abort: AbortController
          priority: PriorityRef
          evicted: boolean
          completed?: SegmentResult
          unregister?: () => void
          unregisterPromote?: () => void
        }
        const inflight = new Map<number, PrefetchEntry>()
        const enqueue = (targetSq: number, speculative: boolean): PrefetchEntry => {
          const existing = inflight.get(targetSq)
          if (existing && !existing.evicted) return existing
          const abort = new AbortController()
          const priority = createPriorityRef(speculative ? 'speculative' : 'required')
          const entry: PrefetchEntry = {
            promise: Promise.resolve() as unknown as Promise<SegmentResult>,
            abort,
            priority,
            evicted: false,
          }
          const clearEntryClaim = () => {
            entry.unregisterPromote?.()
            entry.unregisterPromote = undefined
            entry.unregister?.()
            entry.unregister = undefined
          }
          const task = segment(
            getBase,
            targetSq,
            track,
            false,
            warmed,
            priority,
            speculative ? abort.signal : undefined,
          ).then(result => {
            if (entry.evicted) {
              result.release()
              throw new BudgetDeferError()
            }
            if (priority.current === 'speculative') {
              entry.completed = result
            }
            return result
          }, error => {
            clearEntryClaim()
            if (error instanceof BudgetDeferError) {
              entry.evicted = true
              if (inflight.get(targetSq) === entry) inflight.delete(targetSq)
            }
            throw error
          })
          if (speculative) {
            entry.unregister = byteBudget.registerSpeculative({
              reclaim() {
                if (priority.current === 'required' || entry.evicted) return Promise.resolve()
                entry.evicted = true
                clearEntryClaim()
                if (inflight.get(targetSq) === entry) inflight.delete(targetSq)
                if (entry.completed) {
                  const completed = entry.completed
                  entry.completed = undefined
                  completed.release()
                  return Promise.resolve()
                }
                abort.abort()
                return task.then(result => { result.release() }, () => {})
              },
            })
            entry.unregisterPromote = priority.onPromote(() => {
              entry.unregister?.()
              entry.unregister = undefined
              entry.completed = undefined
            })
          }
          // Attach a no-op handler so a prefetched failure rejected before its turn
          // does not surface as an unhandled rejection; it still throws when awaited in order.
          void task.catch(() => {})
          entry.promise = task
          inflight.set(targetSq, entry)
          return entry
        }
        const fillPrefetch = (fromSq: number, maxInflight: number): void => {
          if (!warmed || prefetchCount <= 0 || signal.aborted) return
          if (!byteBudget.canStartSpeculative()) return
          const limit = Math.min(knownHead, fromSq + prefetchCount - 1)
          for (let nextSq = fromSq; nextSq <= limit && inflight.size < maxInflight; nextSq++) {
            if (!byteBudget.canStartSpeculative()) break
            if (!inflight.has(nextSq)) enqueue(nextSq, true)
          }
        }
        try {
          while (!signal.aborted) {
            let item: SegmentResult
            if (pendingFirst) {
              item = pendingFirst
              pendingFirst = undefined
            } else {
              let entry = inflight.get(sq)
              if (entry && !entry.evicted) {
                // Promote both the outer prefetch entry and its active readBounded coroutine
                // synchronously so neither track can preempt a segment now being awaited.
                entry.priority.promote()
              } else {
                entry = enqueue(sq, false)
              }
              fillPrefetch(sq + 1, prefetchCount + 1)
              try {
                item = await entry.promise
                if (inflight.get(sq) === entry) inflight.delete(sq)
              } catch (error) {
                if (inflight.get(sq) === entry) inflight.delete(sq)
                if (error instanceof BudgetDeferError) {
                  // A speculative prefetch was deferred or preempted before promotion; re-fetch as required.
                  const requiredEntry = enqueue(sq, false)
                  item = await requiredEntry.promise
                  if (inflight.get(sq) === requiredEntry) inflight.delete(sq)
                } else {
                  throw error
                }
              }
            }
            warmed = true
            if (item.head > knownHead) knownHead = item.head
            options.progress?.({ track, phase: 'received', sq, head: item.head, bytes: item.bytes })
            // Keep at most `prefetchCount` already-advertised segments downloading while writing
            // the current segment; pipe backpressure naturally halts further enqueues.
            fillPrefetch(sq + 1, prefetchCount)
            try {
              await writeChunks(output, item.chunks, signal)
            } finally {
              item.release()
            }
            options.progress?.({ track, phase: 'written', sq, head: item.head, bytes: item.bytes })
            sq++
            // Drain already advertised segments so the muxer can seal its first GOP and
            // playback has a complete segment ahead. Pace only once the advertised head is reached,
            // subtracting request, download and pipe-write elapsed time from the segment cadence.
            const delay = Math.max(0, (sq - item.head) * estimator.durationMs(track) - (now() - item.observedAt))
            if (delay > 0) await wait(delay, signal)
          }
          throw abortError()
        } finally {
          pendingFirst?.release()
          pendingFirst = undefined
          for (const entry of inflight.values()) {
            entry.unregisterPromote?.()
            entry.unregisterPromote = undefined
            entry.unregister?.()
            entry.unregister = undefined
            entry.evicted = true
            entry.completed?.release()
            entry.completed = undefined
            entry.abort.abort()
            void entry.promise.then(result => result.release(), () => {})
          }
          inflight.clear()
        }
      }
      const video = pull(() => activeVideoUrl, options.video, 'video', videoHead, firstVideo)
      const audio = pull(() => activeAudioUrl, options.audio, 'audio', audioHead, firstAudio)
      try { await Promise.all([video, audio]) } finally {
        controller.abort()
        await Promise.allSettled([video, audio])
      }
    })()
    await Promise.race([production, pipeFailure])
  } catch (error) {
    if (error instanceof AdaptivePullError || error instanceof StreamFailureError) throw error
    throw new AdaptivePullError('adaptive-request-failed')
  } finally {
    controller.abort()
    await production?.catch(() => {})
    await dispatcherPool?.dispose().catch(() => {})
    options.video.removeListener('error', onPipeError)
    options.audio.removeListener('error', onPipeError)
  }
}
