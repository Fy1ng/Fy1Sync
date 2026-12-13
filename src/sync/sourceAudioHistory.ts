import type { SourceAudioBlock } from '../media/sourceAudio'
import { AUDIO_RATE } from './audioMatch'

interface StoredBlock {
  first: number
  rawFirst: number
  samples: Float32Array
}

// Keep the local live buffer plus one wide match window, with a hard memory bound.
const CAPACITY = 250 * AUDIO_RATE
const ROUNDING_GAP = Math.round(0.002 * AUDIO_RATE)
// Match Chromium MSE's AudioSplicer tolerance (~50 ms): FLV/RTMP-remuxed fMP4 & LL-HLS
// parts routinely jitter ±20 ms in container tfdt while the decoded AAC PCM is continuous.
// Comparing raw container timestamps against the stitched sample clock keeps cumulative
// drift strictly bounded to <= 50 ms while preserving sample-exact phase across parts.
const STITCH_TOLERANCE = Math.round(0.05 * AUDIO_RATE)

export class SourceAudioHistory {
  private blocks: StoredBlock[] = []
  private size = 0
  version = 0

  clear(): void {
    this.blocks = []
    this.size = 0
    this.version++
  }

  append(block: SourceAudioBlock): void {
    const rawFirst = Math.round(block.start * AUDIO_RATE)
    const len = block.samples.length
    if (!Number.isSafeInteger(rawFirst) || !len || len > CAPACITY) return

    // 1. Prefer stitching onto an immediately preceding block within STITCH_TOLERANCE.
    let stitched: number | null = null
    let bestDist = Infinity
    for (let i = this.blocks.length - 1; i >= 0; i--) {
      const entry = this.blocks[i]!
      if (entry.first > rawFirst + STITCH_TOLERANCE) continue
      const entryEnd = entry.first + entry.samples.length
      const dist = Math.abs(rawFirst - entryEnd)
      if (dist <= STITCH_TOLERANCE
        && entry.rawFirst < rawFirst - ROUNDING_GAP
        && rawFirst - entry.rawFirst >= entry.samples.length / 2
        && dist < bestDist) {
        bestDist = dist
        stitched = entryEnd
      }
      if (entry.first < rawFirst - CAPACITY) break
    }

    // 2. If out-of-order backfill has no predecessor, anchor flush before its existing successor.
    if (stitched === null) {
      const rawEnd = rawFirst + len
      for (let i = 0; i < this.blocks.length; i++) {
        const entry = this.blocks[i]!
        if (entry.first < rawEnd - STITCH_TOLERANCE) continue
        if (entry.first > rawEnd + STITCH_TOLERANCE) break
        const dist = Math.abs(entry.first - rawEnd)
        if (dist <= STITCH_TOLERANCE
          && entry.rawFirst > rawFirst + ROUNDING_GAP
          && entry.rawFirst - rawFirst >= len / 2
          && (entry.first + entry.samples.length) - rawEnd >= entry.samples.length / 2
          && dist < bestDist) {
          bestDist = dist
          stitched = entry.first - len
        }
      }
    }

    const first = stitched ?? rawFirst
    const end = first + len
    const rawEnd = rawFirst + len
    const item: StoredBlock = { first, rawFirst, samples: block.samples }

    // 3. Re-stitch an immediately succeeding contiguous chain (e.g. hole-fill or segment
    // replacement) before trimming so a ±50 ms seam closes seamlessly without silence or clipping.
    let shiftedNext: StoredBlock | null = null
    const nextIdx = this.blocks.findIndex(entry =>
      entry.first >= end - STITCH_TOLERANCE
      && entry.first <= end + STITCH_TOLERANCE
      && entry.rawFirst > rawFirst + ROUNDING_GAP
      && entry.rawFirst - rawFirst >= len / 2
      && (entry.first + entry.samples.length) - end >= entry.samples.length / 2)
    if (nextIdx !== -1 && this.blocks[nextIdx]!.first !== end) {
      const delta = end - this.blocks[nextIdx]!.first
      let runEnd = nextIdx
      while (runEnd + 1 < this.blocks.length) {
        const cur = this.blocks[runEnd]!
        const nxt = this.blocks[runEnd + 1]!
        if (Math.abs(nxt.first - (cur.first + cur.samples.length)) > ROUNDING_GAP) break
        runEnd++
      }
      let canShift = delta >= 0 || nextIdx === 0 || this.blocks[nextIdx - 1]!.first < end
      for (let i = nextIdx; canShift && i <= runEnd; i++) {
        const entry = this.blocks[i]!
        if (Math.abs((entry.first + delta) - entry.rawFirst) > STITCH_TOLERANCE) canShift = false
      }
      if (canShift && runEnd + 1 < this.blocks.length) {
        const tail = this.blocks[runEnd]!
        if (tail.first + tail.samples.length + delta > this.blocks[runEnd + 1]!.first) canShift = false
      }
      if (canShift) {
        for (let i = nextIdx; i <= runEnd; i++) this.blocks[i]!.first += delta
        shiftedNext = this.blocks[nextIdx]!
      }
    }

    // 4. Maintain strictly non-overlapping blocks where newer appends always win on overlap.
    // Drop jitter overhang stubs (<= STITCH_TOLERANCE) left by superseded LL-HLS sub-parts.
    const nextBlocks: StoredBlock[] = []
    let nextSize = 0
    let inserted = false
    for (const entry of this.blocks) {
      const eStart = entry.first
      const eEnd = eStart + entry.samples.length
      if (!inserted && eStart >= first) {
        nextBlocks.push(item)
        nextSize += len
        inserted = true
      }
      const sameStartReplace = entry !== shiftedNext
        && Math.abs(entry.rawFirst - rawFirst) <= ROUNDING_GAP
        && eEnd <= end + STITCH_TOLERANCE
      if (sameStartReplace || (eStart >= first && eEnd <= end)) continue
      if (eEnd <= first || eStart >= end) {
        nextBlocks.push(entry)
        nextSize += entry.samples.length
        continue
      }
      if (eStart < first) {
        const leftLen = first - eStart
        nextBlocks.push({ first: eStart, rawFirst: entry.rawFirst, samples: entry.samples.slice(0, leftLen) })
        nextSize += leftLen
      }
      if (!inserted) {
        nextBlocks.push(item)
        nextSize += len
        inserted = true
      }
      const rightBound = shiftedNext && entry !== shiftedNext ? Math.min(eEnd, shiftedNext.first) : eEnd
      if (rightBound > end) {
        const overhang = rightBound - end
        const supersededStub = eStart >= first && overhang <= STITCH_TOLERANCE && entry.rawFirst < rawEnd - ROUNDING_GAP
        if (!supersededStub) {
          const cut = end - eStart
          nextBlocks.push({ first: end, rawFirst: entry.rawFirst + cut, samples: entry.samples.slice(cut, rightBound - eStart) })
          nextSize += overhang
        }
      }
    }
    if (!inserted) {
      nextBlocks.push(item)
      nextSize += len
    }

    this.blocks = nextBlocks
    this.size = nextSize
    while (this.size > CAPACITY) {
      const oldest = this.blocks[0]!, newest = this.blocks.at(-1)!
      const removed = first - oldest.first >= newest.first - first ? this.blocks.shift()! : this.blocks.pop()!
      this.size -= removed.samples.length
    }
  }

  /** Contiguous media samples immediately before the playhead, in integer sample units. */
  range(time: number, seconds: number, notBefore = -Infinity): { first: number; end: number } | null {
    const target = Math.floor(time * AUDIO_RATE)
    const limit = Math.max(target - Math.round(seconds * AUDIO_RATE), Math.ceil(notBefore * AUDIO_RATE))
    if (!Number.isSafeInteger(target) || !(limit < target)) return null
    let spanFirst = -Infinity, spanEnd = -Infinity
    for (const block of this.blocks) {
      if (block.first >= target) break
      const blockEnd = block.first + block.samples.length
      if (spanEnd === -Infinity || block.first - spanEnd > ROUNDING_GAP) {
        spanFirst = block.first
        spanEnd = blockEnd
      } else if (blockEnd > spanEnd) {
        spanEnd = blockEnd
      }
    }
    if (spanEnd === -Infinity || target - spanEnd > AUDIO_RATE / 4) return null
    const end = Math.min(target, spanEnd)
    const first = Math.max(limit, spanFirst)
    return end > first ? { first, end } : null
  }

  copy(first: number, end: number): Float32Array {
    const output = new Float32Array(end - first)
    for (const block of this.blocks) {
      if (block.first >= end) break
      const from = Math.max(first, block.first), to = Math.min(end, block.first + block.samples.length)
      if (from < to) output.set(block.samples.subarray(from - block.first, to - block.first), from - first)
    }
    return output
  }
}
