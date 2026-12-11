/**
 * The moving part of an overlay: scrolling danmaku nodes, their lanes and their runs.
 *
 * Both the main stage and the PiP window use it; each keeps its own subscription, filters
 * and (on the main stage) hover menu. The approach follows the mature web players rather
 * than inventing one:
 *
 * - Widths are measured, not estimated (DPlayer measures, weizhenye/Danmaku reads the box
 *   after a batched insert). A frame's new messages go into the layer in one fragment and
 *   are read back in one layout, so the lane check uses the real width with the real font,
 *   weight, emoji and count badge. An estimate that is short lets the next message into the
 *   lane early and it rides into the tail of this one.
 * - Each run is one linear Web Animation, so the compositor carries the motion.
 * - Quick-launched self-sent bullets optionally perform a short spring arc from the
 *   floating input bar directly into their allocated lane before seamlessly continuing
 *   along the same linear Web Animation scroll path.
 * - A speed change re-times the runs already on screen and the lanes with them (ArtPlayer
 *   resets the remaining path the same way); without that, faster newcomers catch slower
 *   ones in the same lane. A narrower picture pushes lane release back by the width lost.
 */

import { DanmakuLaneAllocator, estimateTextWidth, type LaneLayout } from '../core/danmakuLanes'
import { prefersReducedMotion } from './motion'

/** Room for the text shadow past the box, so a message is gone before its node is. */
const SHADOW_PX = 4
export const LAUNCH_ARC_MS = 480
const LAUNCH_ARC_EASE = 'cubic-bezier(0.22, 0.61, 0.36, 1)'
const LAUNCH_ARC_SAMPLES = 8
const LAUNCH_REDUCED_FADE_MS = 120
const LAUNCH_RIGHT_INSET_PX = 16
/** Minimum horizontal breathing gap (px) separating a newly launched self bullet from existing bullets. */
const LAUNCH_GAP_PX = 24
/** Right-edge clearance (px) so normal bullets never drop on top of a hover-paused bullet entering the edge. */
const HELD_EDGE_GAP_PX = 12
/** Low-frequency fallback cadence to catch missed Web Animation `onfinish` callbacks. */
const SWEEP_FALLBACK_INTERVAL_MS = 250

function roundTenth(value: number): number {
  return Math.round(value * 10) / 10
}

/**
 * Decouples arc geometry (uniform baseline + sinusoidal bow) from WAAPI timing so
 * the easing curve alone governs velocity—preventing double ease-out snap at takeoff.
 */
function buildLaunchArcKeyframes(
  startX: number,
  startY: number,
  landX: number,
  targetY: number,
  stageWidth: number,
): Keyframe[] {
  const dx = landX - startX
  const dy = targetY - startY
  const dist = Math.hypot(dx, dy)
  const arcX = -Math.min(30, Math.max(8, dist * 0.05))
  const arcY = -Math.min(42, Math.max(10, dist * 0.07))
  const maxX = Math.max(12, stageWidth - 24)

  const frames: Keyframe[] = []
  for (let i = 0; i <= LAUNCH_ARC_SAMPLES; i += 1) {
    const s = i / LAUNCH_ARC_SAMPLES
    const bow = Math.sin(Math.PI * s)
    const x = i === 0
      ? startX
      : i === LAUNCH_ARC_SAMPLES
        ? landX
        : roundTenth(Math.max(12, Math.min(maxX, startX + dx * s + arcX * bow)))
    const y = i === 0
      ? startY
      : i === LAUNCH_ARC_SAMPLES
        ? targetY
        : roundTenth(Math.max(0, startY + dy * s + arcY * bow))
    const scale = i === 0
      ? 0.88
      : i === LAUNCH_ARC_SAMPLES
        ? 1
        : Math.round((0.88 + 0.12 * s + 0.08 * bow) * 1000) / 1000
    frames.push({
      transform: `translate3d(${x}px, ${y}px, 0) scale(${scale})`,
      opacity: i === 0 ? 0.88 : 1,
      offset: s,
    })
  }
  return frames
}

export interface LayerLaunchSpec {
  launchId: string
  /** Stage-relative starting coordinates (from the quick-danmaku input bar). */
  originX: number
  originY: number
}

export interface LayerItem<T> {
  node: HTMLElement
  data: T
  /** Null where the platform has no Web Animations (jsdom) or while still in launch arc. */
  run: Animation | null
  /** Active spring-into-lane launch animation, if spawned from QuickDanmakuBar. */
  launchAnim: Animation | null
  /** Wall-clock seconds when `launchAnim` finishes and horizontal scroll begins. */
  launchEndsAt?: number
  launchId?: string
  lane: number
  top: number
  /** Measured width, shadow included. */
  width: number
  /** Where the horizontal scroll run started (right edge for normal bullets, landX for launched ones). */
  from: number
  /** px/s at spawn; the run's playback rate carries any later change. */
  speed: number
  /** Wall-clock seconds when current linear motion snapshot began (for layout-free position estimation). */
  scrollStartedAt?: number
  /** Horizontal x coordinate at `scrollStartedAt`. */
  scrollStartX?: number
  /** Frozen horizontal x coordinate while hover-paused (`held === true`). */
  heldX?: number
  held: boolean
  done: boolean
}

export interface LayerEntry<T> {
  data: T
  /** Text for the fallback width estimate where nothing is laid out (jsdom). */
  text: string
  fontSize: number
  build: () => HTMLElement
  /** Optional spring launch choreography from the right-edge quick bar into the allocated lane. */
  launch?: LayerLaunchSpec
  /** Ensure the message always receives a lane even in saturated rooms (used for quick-launched self bullets). */
  forceLane?: boolean
}

export class ScrollingLayer<T> {
  items: LayerItem<T>[] = []
  private readonly itemsByNode = new WeakMap<Element, LayerItem<T>>()
  private readonly allocator: DanmakuLaneAllocator
  private layout: LaneLayout
  private hasFinishedItems = false
  private lastFallbackSweepMs = -Infinity

  constructor(private readonly host: HTMLElement, layout: LaneLayout) {
    this.layout = layout
    this.allocator = new DanmakuLaneAllocator(layout)
  }

  setLayout(next: LaneLayout, nowMs: number): void {
    const previous = this.layout
    const now = nowMs / 1000
    if (previous.speed > 0 && next.speed > 0 && previous.speed !== next.speed) {
      for (const item of this.items) {
        if (!item.done && !item.held && !item.launchAnim) {
          item.scrollStartX = this.estimateItemLeftX(item, now, now, previous.speed)
          item.scrollStartedAt = now
        }
        item.run?.updatePlaybackRate(next.speed / item.speed)
      }
    }
    this.layout = next
    this.allocator.setLayout(next)
    if (previous.speed > 0 && next.speed > 0 && previous.speed !== next.speed) {
      this.allocator.rescale(now, previous.speed / next.speed)
      // A fixed-duration launch arc does not accelerate when scroll speed increases:
      // re-assert the lane floor until the arc lands and the bullet's tail clears the right edge.
      for (const item of this.items) {
        if (!item.done && item.launchAnim && item.launchEndsAt !== undefined && item.launchEndsAt > now) {
          const tailPastRightSec = Math.max(0, (item.from + item.width + LAUNCH_GAP_PX - next.width) / next.speed)
          this.allocator.reserveUntil(item.lane, item.launchEndsAt + Math.max(0.25, tailPastRightSec + 0.15))
        }
      }
    }
    // A tail that had cleared the old right edge may still be past the new one.
    // Ignore transient zero-width measurements (e.g. during fullscreen/window transitions)
    // so they never delay lane availability by an entire stage width.
    if (next.width > 0 && previous.width > 0 && next.width < previous.width && next.speed > 0) {
      this.allocator.delay((previous.width - next.width) / next.speed)
    }
  }

  /** Estimate an active item's left x at `atSec` without forcing synchronous DOM layout. */
  private estimateItemLeftX(item: LayerItem<T>, atSec: number, nowSec: number, speed: number): number {
    if (item.held) {
      return item.heldX ?? item.scrollStartX ?? item.from
    }
    if (item.launchAnim) {
      // Project the landing point backward/forward along the shared scroll speed so comparing
      // tails against another bullet at `atSec` preserves their exact post-landing separation.
      const endsAt = item.launchEndsAt ?? nowSec
      return item.from + (endsAt - atSec) * speed
    }
    const progress = item.run?.effect?.getComputedTiming?.().progress
    if (typeof progress === 'number' && Number.isFinite(progress)) {
      const clamped = Math.max(0, Math.min(1, progress))
      const currentLeft = item.from + (-item.width - item.from) * clamped
      return currentLeft - (atSec - nowSec) * speed
    }
    const baseX = item.scrollStartX ?? item.from
    const baseT = item.scrollStartedAt ?? nowSec
    return baseX - (atSec - baseT) * speed
  }

  /** Rightmost occupied tail x coordinate in `lane` at wall-clock `atSec` (`-Infinity` if empty). */
  private laneTailAt(lane: number, atSec: number, nowSec: number): number {
    const { width, speed } = this.layout
    let rightmost = -Infinity
    const freeAt = this.allocator.laneFreeAt(lane)
    if (freeAt > 0 && speed > 0) {
      rightmost = Math.max(rightmost, width - (atSec - freeAt) * speed)
    }
    for (const item of this.items) {
      if (item.done || item.lane !== lane) continue
      const tail = this.estimateItemLeftX(item, atSec, nowSec, speed) + item.width
      if (tail > rightmost) rightmost = tail
    }
    return rightmost
  }

  /** Place as many of this frame's messages as there are lanes for; returns the items that actually entered a lane. */
  spawn(entries: readonly LayerEntry<T>[], nowMs: number): LayerItem<T>[] {
    const { width, speed, maxActiveItems } = this.layout
    if (width <= 0 || speed <= 0 || entries.length === 0) return []
    const now = nowMs / 1000
    const heldLanes = new Set<number>()
    const blockedEdgeLanes = new Set<number>()
    let activeCount = 0
    for (const item of this.items) {
      if (item.done) continue
      activeCount += 1
      if (item.held) {
        heldLanes.add(item.lane)
        const heldTail = this.estimateItemLeftX(item, now, now, speed) + item.width
        if (heldTail + HELD_EDGE_GAP_PX > width) blockedEdgeLanes.add(item.lane)
      }
    }
    const free = this.allocator.freeLanes(now, blockedEdgeLanes)
    const activeRoom = maxActiveItems !== undefined && Number.isFinite(maxActiveItems) && maxActiveItems > 0
      ? Math.max(0, Math.floor(maxActiveItems) - activeCount)
      : Number.POSITIVE_INFINITY
    // Always retain forceLane entries (self-sent launches) ahead of general throttling and density caps.
    const taken: LayerEntry<T>[] = []
    let regularSlots = Math.min(free, activeRoom)
    for (const entry of entries) {
      if (entry.forceLane) {
        taken.push(entry)
      } else if (regularSlots > 0) {
        taken.push(entry)
        regularSlots -= 1
      }
    }
    if (taken.length === 0) return []

    const park = `translate3d(${width}px, 0, 0)`
    const nodes = taken.map((entry) => {
      const node = entry.build()
      // Park off the clipped right edge during synchronous measurement instead of toggling
      // visibility: hidden right before starting a compositor-driven Web Animation.
      node.style.transform = park
      return node
    })
    const fragment = document.createDocumentFragment()
    for (const node of nodes) fragment.appendChild(node)
    this.host.appendChild(fragment)
    // One layout for the whole batch: every read comes after every write.
    const widths = nodes.map((node, index) => {
      const box = node.getBoundingClientRect().width
      return Math.ceil(box > 0 ? box : estimateTextWidth(taken[index]!.text, taken[index]!.fontSize)) + SHADOW_PX
    })

    const reducedMotion = prefersReducedMotion()
    const spawned: LayerItem<T>[] = []
    const laneCount = this.allocator.laneCount
    taken.forEach((entry, index) => {
      const node = nodes[index]!
      const itemWidth = widths[index]!
      const launch = entry.launch
      const canArc = Boolean(launch && !reducedMotion && typeof node.animate === 'function')
      let useLaunchArc = canArc
      let launchSec = useLaunchArc ? LAUNCH_ARC_MS / 1000 : 0
      let lane: number
      let top: number
      let landX: number

      if (launch || entry.forceLane) {
        // Choose a lane whose occupied tail stays strictly clear of BOTH the arc midpoint and landing
        // point (avoiding hover-paused lanes and lanes with another arc already in flight). If no lane
        // has clear space for an in-screen spring arc, fall back to a collision-free right-edge scroll-in.
        const idealLandX = launch
          ? Math.max(24, Math.round(width - Math.min(itemWidth, Math.max(120, width * 0.42)) - LAUNCH_RIGHT_INSET_PX))
          : width
        const arcStartX = launch ? Math.max(12, Math.min(Math.max(12, width - 48), launch.originX)) : width
        const idealMidX = Math.max(12, Math.min(arcStartX, idealLandX) - 18)
        // LAUNCH_ARC_EASE reaches arc midpoint (s ≈ 0.5) around t = 0.35 of LAUNCH_ARC_MS.
        const midAtSec = now + launchSec * 0.35
        const landAtSec = now + launchSec
        const arcingLanes = new Set<number>()
        for (const existing of this.items) {
          if (!existing.done && existing.launchAnim) arcingLanes.add(existing.lane)
        }
        let chosen = -1
        let bestLane = 0
        let bestTail = Number.POSITIVE_INFINITY
        let bestAnyLane = 0
        let bestAnyTail = Number.POSITIVE_INFINITY
        for (let candidate = 0; candidate < laneCount; candidate += 1) {
          const tailAtNow = this.laneTailAt(candidate, now, now)
          if (tailAtNow < bestAnyTail) {
            bestAnyTail = tailAtNow
            bestAnyLane = candidate
          }
          if (heldLanes.has(candidate)) continue
          if (tailAtNow < bestTail) {
            bestTail = tailAtNow
            bestLane = candidate
          }
          if (useLaunchArc) {
            if (arcingLanes.has(candidate)) continue
            const tailAtMid = this.laneTailAt(candidate, midAtSec, now)
            const tailAtLand = this.laneTailAt(candidate, landAtSec, now)
            if (tailAtMid + LAUNCH_GAP_PX <= idealMidX && tailAtLand + LAUNCH_GAP_PX <= idealLandX) {
              chosen = candidate
              break
            }
          } else if (tailAtNow + LAUNCH_GAP_PX <= idealLandX) {
            chosen = candidate
            break
          }
        }
        if (chosen >= 0) {
          lane = chosen
          landX = idealLandX
        } else {
          // No lane had clear space for a mid-screen arc: skip the arc and scroll smoothly behind the
          // cleanest lane's live tail from the right edge so mid-flight crossings never occur.
          useLaunchArc = false
          launchSec = 0
          const fallbackLane = bestTail < Number.POSITIVE_INFINITY ? bestLane : bestAnyLane
          const fallbackTail = bestTail < Number.POSITIVE_INFINITY ? bestTail : bestAnyTail
          lane = fallbackLane
          landX = Math.max(width, Math.ceil(fallbackTail + LAUNCH_GAP_PX))
        }
        top = this.allocator.laneTop(lane)
        const tailPastRightSec = Math.max(0, (landX + itemWidth + LAUNCH_GAP_PX - width) / speed)
        const reserveSeconds = useLaunchArc
          ? launchSec + Math.max(0.25, tailPastRightSec + 0.15)
          : tailPastRightSec
        this.allocator.reserveLane(lane, now + reserveSeconds)
      } else {
        const assignment = this.allocator.allocateScroll(now, itemWidth, { skipLanes: blockedEdgeLanes })
        if (!assignment) { node.remove(); return }
        lane = assignment.lane
        top = assignment.top
        landX = width
      }

      const item: LayerItem<T> = {
        node,
        data: entry.data,
        run: null,
        launchAnim: null,
        ...(useLaunchArc && launchSec > 0 ? { launchEndsAt: now + launchSec } : {}),
        ...(launch ? { launchId: launch.launchId } : {}),
        lane,
        top,
        width: itemWidth,
        from: landX,
        speed,
        scrollStartedAt: now + launchSec,
        scrollStartX: landX,
        held: false,
        done: false,
      }

      const startLinearScroll = (alignNowMs: number): void => {
        if (item.done || !node.isConnected) return
        item.scrollStartX = item.from
        item.scrollStartedAt = alignNowMs / 1000
        const scrollFrom = `translate3d(${item.from}px, ${item.top}px, 0)`
        const scrollTo = `translate3d(${-item.width}px, ${item.top}px, 0)`
        node.style.transform = scrollFrom
        if (typeof node.animate !== 'function') return
        const duration = Math.max(100, ((item.from + item.width) / item.speed) * 1000)
        const run = node.animate(
          [{ transform: scrollFrom }, { transform: scrollTo }],
          { duration, easing: 'linear', fill: 'forwards' },
        )
        const timelineCurrent = run.timeline?.currentTime
        run.startTime = typeof timelineCurrent === 'number' && Number.isFinite(timelineCurrent) ? timelineCurrent : alignNowMs
        if (this.layout.speed > 0 && this.layout.speed !== item.speed) {
          run.updatePlaybackRate(this.layout.speed / item.speed)
        }
        run.onfinish = () => {
          item.done = true
          this.hasFinishedItems = true
          this.itemsByNode.delete(node)
          node.remove()
        }
        item.run = run
        if (item.held) run.pause()
      }

      if (useLaunchArc && launch && typeof node.animate === 'function') {
        const startX = Math.max(12, Math.min(Math.max(12, width - 48), launch.originX))
        const startY = Math.max(8, launch.originY)
        const arcFrames = buildLaunchArcKeyframes(startX, startY, landX, top, width)
        node.style.transform = String(arcFrames[0]!.transform)
        const launchAnim = node.animate(
          arcFrames,
          { duration: LAUNCH_ARC_MS, easing: LAUNCH_ARC_EASE, fill: 'forwards' },
        )
        item.launchAnim = launchAnim
        launchAnim.onfinish = () => {
          if (item.launchAnim === launchAnim) {
            item.launchAnim = null
            item.launchEndsAt = undefined
          }
          if (item.done || !node.isConnected) return
          launchAnim.cancel()
          startLinearScroll(performance.now())
        }
      } else if (launch && reducedMotion && typeof node.animate === 'function') {
        startLinearScroll(nowMs)
        node.animate([{ opacity: 0 }, { opacity: 1 }], { duration: LAUNCH_REDUCED_FADE_MS, easing: 'ease-out' })
      } else {
        startLinearScroll(nowMs)
      }

      this.items.push(item)
      this.itemsByNode.set(node, item)
      spawned.push(item)
    })
    return spawned
  }

  /**
   * The node's content grew (a count past what its badge reserves): run it further so the
   * tail still leaves the picture. Position over time is unchanged, so nothing jumps.
   */
  refit(item: LayerItem<T>): void {
    this.refitBatch([item])
  }

  /**
   * Measure a batch of mutated nodes in a single layout pass before writing back animation
   * keyframes/timing, preventing interleaved read-write layout thrashing during burst merges.
   */
  refitBatch(items: readonly LayerItem<T>[]): void {
    if (items.length === 0) return
    const measurements: Array<{ item: LayerItem<T>; next: number }> = []
    for (const item of items) {
      if (item.done || !item.node.isConnected) continue
      const measured = item.node.getBoundingClientRect().width
      if (!(measured > 0)) continue
      const next = Math.ceil(measured) + SHADOW_PX
      if (next > item.width) measurements.push({ item, next })
    }
    for (const { item, next } of measurements) {
      const extra = next - item.width
      item.width = next
      this.allocator.extend(item.lane, extra / this.layout.speed)
      const effect = item.run?.effect
      if (typeof KeyframeEffect !== 'undefined' && effect instanceof KeyframeEffect) {
        effect.setKeyframes([{ transform: `translate3d(${item.from}px, ${item.top}px, 0)` }, { transform: `translate3d(${-next}px, ${item.top}px, 0)` }])
        effect.updateTiming({ duration: ((item.from + next) / item.speed) * 1000 })
      }
    }
  }

  hold(item: LayerItem<T>): void {
    const now = performance.now() / 1000
    item.heldX = this.estimateItemLeftX(item, now, now, this.layout.speed)
    item.held = true
    item.launchAnim?.pause()
    item.run?.pause()
  }

  resume(item: LayerItem<T>): void {
    if (!item.held) return
    item.held = false
    item.scrollStartX = item.heldX ?? item.scrollStartX ?? item.from
    item.scrollStartedAt = performance.now() / 1000
    item.heldX = undefined
    item.launchAnim?.play()
    item.run?.play()
  }

  /**
   * Drop finished runs from the list and remove any completed node whose `onfinish` lagged.
   * When driven at 60/120/144Hz with `nowMs`, only polls `run.playState` at a low fallback
   * cadence unless an `onfinish` callback already marked items dirty.
   */
  sweep(nowMs?: number): void {
    if (this.items.length === 0) {
      this.hasFinishedItems = false
      return
    }
    const checkPlayState = nowMs === undefined
      || this.lastFallbackSweepMs === -Infinity
      || nowMs - this.lastFallbackSweepMs >= SWEEP_FALLBACK_INTERVAL_MS
    if (!this.hasFinishedItems && !checkPlayState) return
    if (nowMs !== undefined && checkPlayState) this.lastFallbackSweepMs = nowMs

    let dirty = false
    for (const item of this.items) {
      if (checkPlayState && !item.done && !item.held && !item.launchAnim && item.run?.playState === 'finished') {
        item.done = true
        this.itemsByNode.delete(item.node)
        item.node.remove()
      }
      if (item.done) dirty = true
    }
    this.hasFinishedItems = false
    if (dirty) this.items = this.items.filter((item) => !item.done)
  }

  remove(match: (item: LayerItem<T>) => boolean): void {
    const kept: LayerItem<T>[] = []
    for (const item of this.items) {
      if (match(item)) {
        item.done = true
        item.launchAnim?.cancel()
        item.launchAnim = null
        item.run?.cancel()
        item.run = null
        this.itemsByNode.delete(item.node)
        item.node.remove()
      } else {
        kept.push(item)
      }
    }
    this.items = kept
  }

  clear(): void {
    for (const item of this.items) {
      item.done = true
      item.launchAnim?.cancel()
      item.launchAnim = null
      item.run?.cancel()
      item.run = null
      this.itemsByNode.delete(item.node)
      item.node.remove()
    }
    this.items = []
    this.hasFinishedItems = false
    this.allocator.reset()
  }

  itemFor(node: Element): LayerItem<T> | undefined {
    const item = this.itemsByNode.get(node)
    return item && !item.done ? item : undefined
  }
}
