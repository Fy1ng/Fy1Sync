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
export const LAUNCH_ARC_MS = 620
const LAUNCH_ARC_EASE = 'cubic-bezier(0.25, 0.46, 0.45, 0.94)'
const LAUNCH_ARC_SAMPLES = 8
const LAUNCH_REDUCED_FADE_MS = 120
const LAUNCH_RIGHT_INSET_PX = 16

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
  const arcX = -Math.min(36, Math.max(12, dist * 0.06))
  const arcY = -Math.min(48, Math.max(14, dist * 0.08))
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
      ? 0.86
      : i === LAUNCH_ARC_SAMPLES
        ? 1
        : Math.round((0.86 + 0.14 * s + 0.1 * bow) * 1000) / 1000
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
  private readonly allocator: DanmakuLaneAllocator
  private layout: LaneLayout

  constructor(private readonly host: HTMLElement, layout: LaneLayout) {
    this.layout = layout
    this.allocator = new DanmakuLaneAllocator(layout)
  }

  setLayout(next: LaneLayout, nowMs: number): void {
    const previous = this.layout
    this.layout = next
    this.allocator.setLayout(next)
    const now = nowMs / 1000
    if (previous.speed > 0 && next.speed > 0 && previous.speed !== next.speed) {
      for (const item of this.items) item.run?.updatePlaybackRate(next.speed / item.speed)
      this.allocator.rescale(now, previous.speed / next.speed)
      // A fixed-duration launch arc does not accelerate when scroll speed increases:
      // re-assert the lane floor until the arc lands and the bullet's tail clears the right edge.
      for (const item of this.items) {
        if (!item.done && item.launchAnim && item.launchEndsAt !== undefined && item.launchEndsAt > now) {
          const tailPastRightSec = Math.max(0, (item.from + item.width - next.width) / next.speed)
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

  /** Place as many of this frame's messages as there are lanes for; returns the items that actually entered a lane. */
  spawn(entries: readonly LayerEntry<T>[], nowMs: number): LayerItem<T>[] {
    const { width, speed } = this.layout
    if (width <= 0 || speed <= 0 || entries.length === 0) return []
    const now = nowMs / 1000
    const free = this.allocator.freeLanes(now)
    // Always retain forceLane entries (self-sent quick launches) ahead of general throttling.
    const taken: LayerEntry<T>[] = []
    let regularSlots = free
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
    taken.forEach((entry, index) => {
      const node = nodes[index]!
      const itemWidth = widths[index]!
      const launch = entry.launch
      const landX = launch
        ? Math.max(24, Math.round(width - Math.min(itemWidth, Math.max(120, width * 0.42)) - LAUNCH_RIGHT_INSET_PX))
        : width
      const launchSec = launch && !reducedMotion && typeof node.animate === 'function' ? LAUNCH_ARC_MS / 1000 : 0
      const tailPastRightSec = launch ? Math.max(0, (landX + itemWidth - width) / speed) : itemWidth / speed
      const reserveSeconds = launch
        ? launchSec + Math.max(0.25, tailPastRightSec + 0.15)
        : undefined
      const assignment = this.allocator.allocateScroll(now, itemWidth, {
        force: entry.forceLane,
        ...(reserveSeconds !== undefined ? { reserveSeconds } : {}),
      })
      if (!assignment) { node.remove(); return }

      const item: LayerItem<T> = {
        node,
        data: entry.data,
        run: null,
        launchAnim: null,
        ...(launch && launchSec > 0 ? { launchEndsAt: now + launchSec } : {}),
        ...(launch ? { launchId: launch.launchId } : {}),
        lane: assignment.lane,
        top: assignment.top,
        width: itemWidth,
        from: landX,
        speed,
        held: false,
        done: false,
      }

      const startLinearScroll = (alignNowMs: number): void => {
        if (item.done || !node.isConnected) return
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
        run.onfinish = () => { item.done = true; node.remove() }
        item.run = run
        if (item.held) run.pause()
      }

      if (launch && typeof node.animate === 'function') {
        if (reducedMotion) {
          startLinearScroll(nowMs)
          node.animate([{ opacity: 0 }, { opacity: 1 }], { duration: LAUNCH_REDUCED_FADE_MS, easing: 'ease-out' })
        } else {
          const startX = Math.max(12, Math.min(Math.max(12, width - 48), launch.originX))
          const startY = Math.max(8, launch.originY)
          const arcFrames = buildLaunchArcKeyframes(startX, startY, landX, assignment.top, width)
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
        }
      } else {
        startLinearScroll(nowMs)
      }

      this.items.push(item)
      spawned.push(item)
    })
    return spawned
  }

  /**
   * The node's content grew (a count past what its badge reserves): run it further so the
   * tail still leaves the picture. Position over time is unchanged, so nothing jumps.
   */
  refit(item: LayerItem<T>): void {
    const measured = item.node.getBoundingClientRect().width
    if (!(measured > 0)) return
    const next = Math.ceil(measured) + SHADOW_PX
    if (next <= item.width) return
    const extra = next - item.width
    item.width = next
    this.allocator.extend(item.lane, extra / this.layout.speed)
    const effect = item.run?.effect
    if (typeof KeyframeEffect !== 'undefined' && effect instanceof KeyframeEffect) {
      effect.setKeyframes([{ transform: `translate3d(${item.from}px, ${item.top}px, 0)` }, { transform: `translate3d(${-next}px, ${item.top}px, 0)` }])
      effect.updateTiming({ duration: ((item.from + next) / item.speed) * 1000 })
    }
  }

  hold(item: LayerItem<T>): void {
    item.held = true
    item.launchAnim?.pause()
    item.run?.pause()
  }

  resume(item: LayerItem<T>): void {
    if (!item.held) return
    item.held = false
    item.launchAnim?.play()
    item.run?.play()
  }

  /** Drop finished runs from the list and remove any completed node whose onfinish lagged. */
  sweep(): void {
    let dirty = false
    for (const item of this.items) {
      if (!item.done && !item.held && !item.launchAnim && item.run?.playState === 'finished') {
        item.done = true
        item.node.remove()
      }
      if (item.done) dirty = true
    }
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
      item.node.remove()
    }
    this.items = []
    this.allocator.reset()
  }

  itemFor(node: Element): LayerItem<T> | undefined {
    return this.items.find((item) => item.node === node)
  }
}
