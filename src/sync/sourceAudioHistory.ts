import type { SourceAudioBlock } from '../media/sourceAudio'
import { AUDIO_RATE } from './audioMatch'

interface StoredBlock {
  first: number
  samples: Float32Array
}

// Keep the local live buffer plus one wide match window, with a hard memory bound.
const CAPACITY = 250 * AUDIO_RATE
const ROUNDING_GAP = Math.round(0.002 * AUDIO_RATE)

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
    const first = Math.round(block.start * AUDIO_RATE)
    if (!Number.isSafeInteger(first) || !block.samples.length || block.samples.length > CAPACITY) return
    const item = { first, samples: block.samples }
    const last = this.blocks.at(-1)
    if (!last || last.first < first) this.blocks.push(item)
    else {
      const index = this.blocks.findIndex(entry => entry.first >= first)
      if (this.blocks[index]!.first === first) {
        this.size -= this.blocks[index]!.samples.length
        this.blocks[index] = item
      } else this.blocks.splice(index, 0, item)
    }
    this.size += item.samples.length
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
    let end = target, first = target
    for (let index = this.blocks.length - 1; index >= 0; index--) {
      const block = this.blocks[index]!
      if (block.first >= first) continue
      const blockEnd = block.first + block.samples.length
      if (first === target) {
        if (target - blockEnd > AUDIO_RATE / 4) break
        end = Math.min(target, blockEnd)
      } else if (first - blockEnd > ROUNDING_GAP) break
      first = Math.max(limit, block.first)
      if (first === limit) break
    }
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
