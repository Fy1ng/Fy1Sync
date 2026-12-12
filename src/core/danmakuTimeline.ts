/**
 * Danmaku timeline.
 *
 * A danmaku is never shown when it arrives. It is parked on a timeline keyed by
 * the *commentary media time* the message belongs to, and only released once
 * playback reaches that time. Because the commentary source is the one that gets
 * rewound to match the official picture, scheduling against its media time makes
 * the overlay inherit the sync offset for free: rewind the commentary by 5s and
 * every danmaku shows up 5s later, in step with the picture.
 *
 * The timeline is deliberately dumb about wall clock. The caller decides which
 * media time a message maps to (see `scheduleTimeFor`) and then pumps the
 * timeline with the current media time on every frame.
 */

import {
  DEFAULT_BUFFER_RETENTION_SECONDS,
  normalizeBufferRetentionSeconds,
  type DouyuGiftMetadata,
  type DouyuSenderMetadata,
} from './types'
import type { BilibiliMetadata } from './bilibiliMetadata'
import type { DouyinMessageMetadata } from '../../server/danmaku/douyinProtocol'
import type { HuyaChatMetadata } from '../../server/danmaku/huyaMessage'

export interface DanmakuMessage extends BilibiliMetadata {
  id: string
  text: string
  user: string
  color: string
  platform?: 'douyu' | 'huya' | 'douyin' | 'bilibili'
  system?: boolean
  huyaGift?: { id: string; count: number; name?: string }
  /** Commentary media time (seconds) at which this message should appear. */
  scheduleTime: number
  room?: string
  douyuLotteryActivityId?: string
  douyin?: DouyinMessageMetadata
  huyaChat?: HuyaChatMetadata
  platformActivityKey?: string
  /** Wall clock (ms) the message was originally received. */
  receivedAt: number
  /** Only public server facts. A local identity badge is a separate render decision. */
  sender?: DouyuSenderMetadata
  /** Present only for an actual gift event, never for a chat text that mentions gifts. */
  gift?: DouyuGiftMetadata
  dms?: number
  duplicateGroupId?: string
  duplicateCount?: number
  selfSent?: boolean
  /** Public numeric Douyin room message ID (from `douyin:<roomId>:<msgId>`), used for local send attribution. */
  douyinMessageId?: string
  /** Public Douyu room message ID (from relayed `ChatMessage.id`), used for local send reconciliation. */
  douyuMessageId?: string
  /** Temporary local optimistic message awaiting server confirmation/echo settlement. */
  optimistic?: boolean
  /** Temporary local optimistic Huya message awaiting exact server echo settlement. */
  optimisticHuya?: boolean
}

export interface DanmakuTimelineOptions {
  /**
   * Messages scheduled more than this many seconds behind the playhead are
   * dropped instead of shown, so a long seek forward does not dump a wall of
   * stale danmaku on screen.
   */
  maxLagSeconds?: number
  /** Hard cap on parked messages; oldest are discarded first. */
  capacity?: number
}

export interface DanmakuTimelineStats {
  pending: number
  released: number
  expired: number
  overflowed: number
}

const DEFAULT_MAX_LAG_SECONDS = 8
/** Enough for ~180 s of delayed replay at busy-match density (65-80 msg/s) without overflowing. */
export const DEFAULT_DANMAKU_TIMELINE_CAPACITY = 12_000
/** Upper bound on parked danmaku capacity for extended local DVR windows (up to 600 s). */
export const MAX_DANMAKU_TIMELINE_CAPACITY = 40_000
const IMMINENT_PROTECT_SECONDS = 5

/** Scale parked danmaku capacity proportionally with local DVR retention above the 180 s baseline. */
export function danmakuTimelineCapacityForRetention(retentionSeconds: number): number {
  const normalized = normalizeBufferRetentionSeconds(retentionSeconds)
  const scaled = Math.ceil((normalized / DEFAULT_BUFFER_RETENTION_SECONDS) * DEFAULT_DANMAKU_TIMELINE_CAPACITY)
  return Math.min(MAX_DANMAKU_TIMELINE_CAPACITY, Math.max(DEFAULT_DANMAKU_TIMELINE_CAPACITY, scaled))
}

function isPriorityMessage(message: DanmakuMessage): boolean {
  return Boolean(message.system || message.gift || message.huyaGift || message.bilibiliGift || message.superChat)
}

export class DanmakuTimeline {
  private readonly maxLagSeconds: number
  private capacity: number
  private pending: DanmakuMessage[] = []
  private cursor = 0
  private hasCursor = false
  private thinStep = 0
  private released = 0
  private expired = 0
  private overflowed = 0

  constructor(options: DanmakuTimelineOptions = {}) {
    this.maxLagSeconds = options.maxLagSeconds ?? DEFAULT_MAX_LAG_SECONDS
    this.capacity = Math.max(1, Math.floor(options.capacity ?? DEFAULT_DANMAKU_TIMELINE_CAPACITY))
  }

  /** Adjust parked message capacity at runtime; shrinks trim excess via the normal overflow policy. */
  setCapacity(capacity: number): void {
    if (!Number.isFinite(capacity)) return
    const next = Math.max(1, Math.floor(capacity))
    if (next === this.capacity) return
    this.capacity = next
    if (this.pending.length > this.capacity) this.trimOverflow()
  }

  /** Park a message. Insertion keeps `pending` sorted by `scheduleTime`. */
  push(message: DanmakuMessage): void {
    const last = this.pending.at(-1)
    if (!last || last.scheduleTime <= message.scheduleTime) {
      this.pending.push(message)
    } else {
      const index = this.upperBound(message.scheduleTime)
      this.pending.splice(index, 0, message)
    }
    if (this.pending.length > this.capacity) this.trimOverflow()
  }

  /**
   * Evict past capacity without starving messages due at the playhead:
   * 1. Purge entries already older than the playhead's max-lag expiry window.
   * 2. If still over capacity, keep imminent messages near the playhead intact and
   *    thin the distant future tail evenly so delayed playback stays continuous.
   */
  private trimOverflow(): void {
    if (this.hasCursor) {
      const expireBefore = this.cursor - this.maxLagSeconds
      let stale = 0
      while (stale < this.pending.length && this.pending[stale]!.scheduleTime < expireBefore) {
        stale += 1
      }
      if (stale > 0) {
        this.pending.splice(0, stale)
        this.expired += stale
      }
      if (this.pending.length <= this.capacity) return
    }

    let protectedCount = 1
    if (this.hasCursor) {
      const imminentLimit = this.cursor + IMMINENT_PROTECT_SECONDS
      const maxProtected = Math.min(
        this.pending.length - 1,
        Math.max(1, Math.floor(this.capacity * 0.25)),
      )
      while (protectedCount < maxProtected && this.pending[protectedCount]!.scheduleTime <= imminentLimit) {
        protectedCount += 1
      }
    }

    while (this.pending.length > this.capacity) {
      const tailStart = Math.min(protectedCount, this.pending.length - 1)
      const victim = this.selectThinningVictim(tailStart)
      this.pending.splice(victim, 1)
      this.overflowed += 1
    }
  }

  /**
   * Pick a future-tail message from the locally densest time cluster (smallest neighbor
   * scheduleTime span), preferring non-priority chat over gifts/system notices.
   * Sampling up to 64 evenly-spaced candidates keeps overflow O(1) even at 12k capacity.
   */
  private selectThinningVictim(tailStart: number): number {
    const length = this.pending.length
    const tailLength = length - tailStart
    if (tailLength <= 1) return tailStart
    const samples = Math.min(tailLength, 64)
    const step = tailLength / samples
    const phase = this.thinStep % tailLength
    this.thinStep = (this.thinStep + 1) % Math.max(1, tailLength)

    let bestNormal = -1
    let bestNormalSpan = Number.POSITIVE_INFINITY
    let bestAny = tailStart
    let bestAnySpan = Number.POSITIVE_INFINITY

    for (let s = 0; s < samples; s += 1) {
      const index = tailStart + ((phase + Math.floor(s * step)) % tailLength)
      const prevTime = index > 0 ? this.pending[index - 1]!.scheduleTime : this.pending[index]!.scheduleTime
      const curTime = this.pending[index]!.scheduleTime
      const nextTime = index + 1 < length ? this.pending[index + 1]!.scheduleTime : curTime + (curTime - prevTime)
      const span = nextTime - prevTime
      if (span < bestAnySpan) {
        bestAnySpan = span
        bestAny = index
      }
      if (!isPriorityMessage(this.pending[index]!) && span < bestNormalSpan) {
        bestNormalSpan = span
        bestNormal = index
      }
    }
    return bestNormal !== -1 ? bestNormal : bestAny
  }

  /**
   * Release every message whose `scheduleTime` has been reached.
   * Messages that fell too far behind the playhead are counted as expired and
   * never returned.
   */
  advance(mediaTime: number): DanmakuMessage[] {
    if (!Number.isFinite(mediaTime)) return []
    const ready: DanmakuMessage[] = []
    let index = 0
    while (index < this.pending.length) {
      const message = this.pending[index]
      if (!message || message.scheduleTime > mediaTime) break
      if (mediaTime - message.scheduleTime > this.maxLagSeconds) {
        this.expired += 1
      } else {
        ready.push(message)
      }
      index += 1
    }
    if (index > 0) this.pending.splice(0, index)
    this.released += ready.length
    this.cursor = mediaTime
    this.hasCursor = true
    return ready
  }

  /**
   * A backwards seek (manual sync rewind) means the picture is now showing
   * earlier content. Anything already released stays released — it cannot be
   * un-shown — but the timeline must not treat the new, smaller media time as a
   * forward jump and expire the queue.
   */
  handleSeek(mediaTime: number): void {
    if (!Number.isFinite(mediaTime)) return
    this.cursor = mediaTime
    this.hasCursor = true
  }

  /**
   * Release everything parked, due or not. While the commentary is paused its media time
   * stands still, so holding chat for it would only pile messages up until they expire.
   */
  releaseAll(): DanmakuMessage[] {
    const ready = this.pending
    this.pending = []
    this.released += ready.length
    return ready
  }

  clear(): void {
    this.pending = []
    this.thinStep = 0
  }

  updatePending(
    predicate: (message: DanmakuMessage) => boolean,
    updater: (message: DanmakuMessage) => DanmakuMessage,
  ): boolean {
    let updated = false
    for (let index = 0; index < this.pending.length; index++) {
      const current = this.pending[index]!
      if (!predicate(current)) continue
      this.pending[index] = updater(current)
      updated = true
    }
    return updated
  }

  /** Remove and return parked messages matching `predicate` without counting them as released or expired. */
  takePending(predicate: (message: DanmakuMessage) => boolean): DanmakuMessage[] {
    if (this.pending.length === 0) return []
    const taken: DanmakuMessage[] = []
    let write = 0
    for (let read = 0; read < this.pending.length; read++) {
      const current = this.pending[read]!
      if (predicate(current)) {
        taken.push(current)
      } else {
        this.pending[write++] = current
      }
    }
    if (taken.length > 0) this.pending.length = write
    return taken
  }

  reset(): void {
    this.pending = []
    this.cursor = 0
    this.hasCursor = false
    this.thinStep = 0
    this.released = 0
    this.expired = 0
    this.overflowed = 0
  }

  get playhead(): number {
    return this.cursor
  }

  stats(): DanmakuTimelineStats {
    return {
      pending: this.pending.length,
      released: this.released,
      expired: this.expired,
      overflowed: this.overflowed,
    }
  }

  private upperBound(scheduleTime: number): number {
    let low = 0
    let high = this.pending.length
    while (low < high) {
      const mid = (low + high) >> 1
      const candidate = this.pending[mid]
      if (candidate && candidate.scheduleTime <= scheduleTime) low = mid + 1
      else high = mid
    }
    return low
  }
}

/** Longest stretch the live edge is carried forward without a fresh reading. */
const MAX_EDGE_EXTRAPOLATION_SECONDS = 15

/**
 * The live edge between readings.
 *
 * `seekableEnd` only moves when a new segment lands, so it steps forward a few seconds at a
 * time. Scheduling against those steps gives every message of one step the same media time:
 * they are released in the same frame and enter the overlay as a column. The real edge moves
 * at one second per second, so between readings it is carried forward by the wall clock.
 */
export class LiveEdgeClock {
  private reading = Number.NaN
  private readAt = 0
  private last = Number.NEGATIVE_INFINITY

  estimate(seekableEnd: number, nowMs: number): number {
    // A large step back is a new stream, not a late reading.
    if (seekableEnd < this.reading - MAX_EDGE_EXTRAPOLATION_SECONDS) this.last = Number.NEGATIVE_INFINITY
    if (seekableEnd !== this.reading) {
      this.reading = seekableEnd
      this.readAt = nowMs
    }
    const elapsed = Math.min(MAX_EDGE_EXTRAPOLATION_SECONDS, Math.max(0, (nowMs - this.readAt) / 1000))
    // Never backwards: a segment shorter than the time since the last one must not reorder chat.
    this.last = Math.max(this.last, seekableEnd + elapsed)
    return this.last
  }

  reset(): void {
    this.reading = Number.NaN
    this.last = Number.NEGATIVE_INFINITY
  }
}

/**
 * Map a just-arrived danmaku to a commentary media time.
 *
 * Live: the message was written by viewers watching the commentary live edge, so
 * that is the media time it belongs to. When the commentary has been rewound for
 * sync, `currentTime` sits behind `seekableEnd` and the message correctly waits
 * out the difference.
 *
 * VOD/file: there is no live edge, so the message belongs to "now" and shows up
 * after one pump.
 */
export function scheduleTimeFor(snapshot: {
  currentTime: number
  timebase: { kind: 'vod' | 'live'; seekableEnd?: number }
}, edge?: { clock: LiveEdgeClock; nowMs: number }): number {
  if (snapshot.timebase.kind === 'live' && Number.isFinite(snapshot.timebase.seekableEnd ?? NaN)) {
    const seekableEnd = snapshot.timebase.seekableEnd as number
    return edge ? edge.clock.estimate(seekableEnd, edge.nowMs) : seekableEnd
  }
  return snapshot.currentTime
}
