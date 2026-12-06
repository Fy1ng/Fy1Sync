/**
 * Shared micro-interaction helpers for the studio chrome:
 * - Reduced-motion & Web Animations API capability checks (auto-noop in jsdom and under reduce).
 * - Transform-immune relative layout measurement for sliding indicators.
 * - StrictMode-safe, sanitized, inert exit ghosts so React unmounts and accessibility states
 *   remain synchronous while Chromium renders smooth exit transitions.
 */

export const EASE_OUT = 'cubic-bezier(0.2, 0.7, 0.2, 1)'
export const EASE_SPRING = 'cubic-bezier(0.22, 1.25, 0.36, 1)'
export const EASE_EXIT = 'cubic-bezier(0.4, 0, 1, 1)'

export interface RelativeBox {
  left: number
  top: number
  width: number
  height: number
}

export function prefersReducedMotion(): boolean {
  try {
    return typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches
  } catch {
    return false
  }
}

export function supportsMotion(): boolean {
  return typeof HTMLElement !== 'undefined'
    && typeof HTMLElement.prototype.animate === 'function'
    && !prefersReducedMotion()
}

export function canAnimateElement(el: Element | null | undefined): boolean {
  return el instanceof Element
    && typeof el.animate === 'function'
    && !prefersReducedMotion()
}

/**
 * Measures `el`'s box in `container`'s padding-box coordinates without being skewed by CSS
 * `transform: scale(...)` on ancestor popovers or modal sheets. Accounts for intermediate
 * offsetParents' borders and scroll offsets, falling back to bounding-rect subtraction when
 * `el` is not offset-descended from `container`.
 */
export function measureRelativeBox(el: HTMLElement, container: HTMLElement): RelativeBox | null {
  const width = el.offsetWidth
  const height = el.offsetHeight
  if (width <= 0 || height <= 0) return null

  let left = 0
  let top = 0
  let current: HTMLElement | null = el
  let reached = false
  while (current) {
    left += current.offsetLeft
    top += current.offsetTop
    const parent = current.offsetParent as HTMLElement | null
    if (parent === container) {
      reached = true
      break
    }
    if (!parent) break
    left += parent.clientLeft - parent.scrollLeft
    top += parent.clientTop - parent.scrollTop
    current = parent
  }

  if (reached) return { left, top, width, height }

  const elRect = el.getBoundingClientRect()
  const containerRect = container.getBoundingClientRect()
  if (elRect.width <= 0 || elRect.height <= 0) return null
  return {
    left: elRect.left - containerRect.left - container.clientLeft + container.scrollLeft,
    top: elRect.top - containerRect.top - container.clientTop + container.scrollTop,
    width: elRect.width,
    height: elRect.height,
  }
}

const STRIP_ATTRS = [
  'id',
  'aria-live',
  'aria-modal',
  'aria-labelledby',
  'aria-describedby',
  'aria-controls',
  'tabindex',
  'popover',
  'open',
  'name',
  'data-notice-key',
  'data-group-key',
  'data-pointer-held',
  'data-held',
  'data-room-id',
  'data-open',
  'data-popover-open',
  'data-tour',
  'data-dragging',
] as const

/**
 * Strip only modal/live-region landmark roles that global JS queries or screen-reader
 * heuristics inspect; keep layout/widget roles (`tab`, `tablist`, `tabpanel`, `radiogroup`,
 * etc.) intact so CSS rules like `[role='tablist']` / `[role='tab']` never reflow during exit.
 * The ghost root is always `aria-hidden="true"` + `inert` + `pointer-events: none`.
 */
const STRIP_ROLES = new Set(['dialog', 'alertdialog', 'status', 'alert', 'log', 'region'])
const SKIP_MEDIA_TAGS = new Set(['VIDEO', 'AUDIO', 'IFRAME', 'SCRIPT'])

export interface ScrollPair {
  target: HTMLElement
  top: number
  left: number
}

function scrubGhostElement(node: Element): void {
  for (const attr of STRIP_ATTRS) node.removeAttribute(attr)
  const role = node.getAttribute('role')
  if (role && STRIP_ROLES.has(role.toLowerCase())) {
    node.removeAttribute('role')
  }
}

function syncVisualNodeState(src: Element, dst: Element, scrollPairs: ScrollPair[]): void {
  if (src instanceof HTMLCanvasElement && dst instanceof HTMLCanvasElement) {
    if (src.width > 0 && src.height > 0) {
      dst.width = src.width
      dst.height = src.height
      try {
        const ctx = dst.getContext('2d')
        ctx?.drawImage(src, 0, 0)
      } catch {
        // Ignore tainted or WebGPU-context canvases cleanly.
      }
    }
  } else if (src instanceof HTMLInputElement && dst instanceof HTMLInputElement) {
    // Strip `name` BEFORE syncing `checked` so cloned radios never mutate live radio groups.
    dst.removeAttribute('name')
    dst.value = src.value
    dst.checked = src.checked
    dst.indeterminate = src.indeterminate
  } else if (src instanceof HTMLTextAreaElement && dst instanceof HTMLTextAreaElement) {
    dst.value = src.value
  } else if (src instanceof HTMLSelectElement && dst instanceof HTMLSelectElement) {
    dst.selectedIndex = src.selectedIndex
  } else if (src instanceof HTMLOptionElement && dst instanceof HTMLOptionElement) {
    dst.selected = src.selected
  }

  scrubGhostElement(dst)

  if (src instanceof HTMLElement && dst instanceof HTMLElement) {
    if (src.scrollTop !== 0 || src.scrollLeft !== 0) {
      scrollPairs.push({ target: dst, top: src.scrollTop, left: src.scrollLeft })
    }
  }
}

function cloneNodePaired(
  src: Node,
  scrollPairs: ScrollPair[],
  skipChild?: (node: Node) => boolean,
): Node | null {
  if (skipChild?.(src)) return null
  if (src instanceof Element) {
    if (SKIP_MEDIA_TAGS.has(src.tagName)) return null
    const dst = src.cloneNode(false) as Element
    syncVisualNodeState(src, dst, scrollPairs)
    for (const child of src.childNodes) {
      const clonedChild = cloneNodePaired(child, scrollPairs, skipChild)
      if (clonedChild) dst.appendChild(clonedChild)
    }
    if (src instanceof HTMLSelectElement && dst instanceof HTMLSelectElement) {
      dst.selectedIndex = src.selectedIndex
    }
    return dst
  }
  return src.cloneNode(false)
}

function markGhostRoot(root: HTMLElement): void {
  root.setAttribute('aria-hidden', 'true')
  ;(root as HTMLElement & { inert?: boolean }).inert = true
  root.style.pointerEvents = 'none'
}

/**
 * Lockstep-clones `source` into an inert visual ghost while keeping 1:1 source/clone pairing
 * for canvas bitmaps, live form values, and scroll offsets, even when media or skipped children
 * are omitted.
 */
export function cloneVisualSubtree(
  source: HTMLElement,
  options?: { skipChild?: (node: Node) => boolean },
): { clone: HTMLElement; scrollPairs: ScrollPair[] } {
  const scrollPairs: ScrollPair[] = []
  const clone = source.cloneNode(false) as HTMLElement
  syncVisualNodeState(source, clone, scrollPairs)
  for (const child of source.childNodes) {
    const clonedChild = cloneNodePaired(child, scrollPairs, options?.skipChild)
    if (clonedChild) clone.appendChild(clonedChild)
  }
  markGhostRoot(clone)
  return { clone, scrollPairs }
}

/**
 * Lockstep-clones `source`'s children into `target` (e.g. `<dialog class="sheet">` into
 * `<div class="sheet-exit-card">`) while skipping live-portal nodes without breaking pairing.
 */
export function cloneVisualChildrenInto(
  source: HTMLElement,
  target: HTMLElement,
  options?: { skipChild?: (node: Node) => boolean },
): ScrollPair[] {
  const scrollPairs: ScrollPair[] = []
  if (source.scrollTop !== 0 || source.scrollLeft !== 0) {
    scrollPairs.push({ target, top: source.scrollTop, left: source.scrollLeft })
  }
  for (const child of source.childNodes) {
    const clonedChild = cloneNodePaired(child, scrollPairs, options?.skipChild)
    if (clonedChild) target.appendChild(clonedChild)
  }
  scrubGhostElement(target)
  markGhostRoot(target)
  return scrollPairs
}

/** Applies captured scroll offsets after the ghost subtree is mounted and laid out. */
export function applyScrollOffsets(scrollPairs: readonly ScrollPair[]): void {
  for (const { target, top, left } of scrollPairs) {
    target.scrollTop = top
    target.scrollLeft = left
  }
}

/**
 * Strips live landmark/modal semantics, IDs, media elements, and interactive affordances from
 * an already-cloned DOM subtree without stripping CSS layout roles or mutating `:disabled` styles.
 */
export function sanitizeExitGhostClone(clone: HTMLElement, source?: HTMLElement): void {
  if (source) {
    const sourceCanvases = source.querySelectorAll('canvas')
    const cloneCanvases = clone.querySelectorAll('canvas')
    const count = Math.min(sourceCanvases.length, cloneCanvases.length)
    for (let i = 0; i < count; i += 1) {
      const src = sourceCanvases[i]!
      const dst = cloneCanvases[i]!
      if (src.width <= 0 || src.height <= 0) continue
      dst.width = src.width
      dst.height = src.height
      try {
        const ctx = dst.getContext('2d')
        ctx?.drawImage(src, 0, 0)
      } catch {
        // Ignore tainted or WebGPU-context canvases cleanly.
      }
    }
  }

  for (const media of clone.querySelectorAll('video, audio, iframe, script')) {
    media.remove()
  }

  scrubGhostElement(clone)
  for (const descendant of clone.querySelectorAll('*')) {
    scrubGhostElement(descendant)
  }

  markGhostRoot(clone)
}

/**
 * Captures a single static snapshot frame from a live `<video>` or `<canvas>` onto a fresh
 * `<canvas>` for smooth hide transitions without ever detaching or duplicating the media element.
 */
export function snapshotVisualToCanvas(
  media: HTMLVideoElement | HTMLCanvasElement | null | undefined,
  width: number,
  height: number,
  crop?: { sx: number; sy: number; sw: number; sh: number },
): HTMLCanvasElement | null {
  if (!media || width <= 0 || height <= 0) return null
  if (media instanceof HTMLVideoElement) {
    if (media.readyState < 2 || media.videoWidth <= 0 || media.videoHeight <= 0) return null
  } else if (media.width <= 0 || media.height <= 0) {
    return null
  }
  const canvas = document.createElement('canvas')
  const dpr = Math.min(window.devicePixelRatio || 1, 2)
  canvas.width = Math.max(1, Math.round(width * dpr))
  canvas.height = Math.max(1, Math.round(height * dpr))
  try {
    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    if (crop) {
      ctx.drawImage(media, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, canvas.width, canvas.height)
    } else {
      ctx.drawImage(media, 0, 0, canvas.width, canvas.height)
    }
    return canvas
  } catch {
    return null
  }
}

interface SlotGhostHandle {
  cancelled: boolean
  activeCleanup: (() => void) | null
}

export interface MountedGhost {
  root: HTMLElement
  animations: readonly Animation[]
  timeoutMs: number
  onCleanup?: () => void
}

const slotGhostsByHost = new WeakMap<Element, Map<string, SlotGhostHandle>>()

function hostSlotMap(host: Element): Map<string, SlotGhostHandle> {
  let map = slotGhostsByHost.get(host)
  if (!map) {
    map = new Map()
    slotGhostsByHost.set(host, map)
  }
  return map
}

/**
 * Synchronously cancels both pending microtask ghosts (e.g. React 19 StrictMode remounts)
 * and already-running DOM ghosts for `(host, slot)`.
 */
export function cancelSlotGhost(host: Element | null | undefined, slot: string): void {
  if (!host) return
  const map = slotGhostsByHost.get(host)
  const existing = map?.get(slot)
  if (!existing) return
  existing.cancelled = true
  map!.delete(slot)
  existing.activeCleanup?.()
  existing.activeCleanup = null
}

/**
 * Schedules a purely visual exit ghost on `(host, slot)` in a microtask so React 19 StrictMode's
 * synchronous mount -> cleanup -> remount cancels it before a single node touches the DOM, while
 * genuine unmounts paint seamlessly on the very next frame.
 */
export function scheduleSlotGhost(
  host: Element | null | undefined,
  slot: string,
  mount: () => MountedGhost | null,
): void {
  if (!host || !host.isConnected || !supportsMotion()) return
  cancelSlotGhost(host, slot)
  const map = hostSlotMap(host)
  const handle: SlotGhostHandle = { cancelled: false, activeCleanup: null }
  map.set(slot, handle)

  queueMicrotask(() => {
    if (handle.cancelled || !host.isConnected) {
      if (map.get(slot) === handle) map.delete(slot)
      return
    }
    const mounted = mount()
    if (!mounted) {
      if (map.get(slot) === handle) map.delete(slot)
      return
    }
    let cleaned = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const cleanup = (): void => {
      if (cleaned) return
      cleaned = true
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      for (const anim of mounted.animations) {
        try { anim.cancel() } catch { /* Ignore finished animations. */ }
      }
      mounted.onCleanup?.()
      mounted.root.remove()
      if (map.get(slot) === handle) map.delete(slot)
    }
    handle.activeCleanup = cleanup
    let remaining = mounted.animations.length
    if (remaining === 0) {
      cleanup()
      return
    }
    const onDone = (): void => {
      remaining -= 1
      if (remaining <= 0) cleanup()
    }
    for (const anim of mounted.animations) {
      anim.onfinish = onDone
      anim.oncancel = onDone
    }
    timer = setTimeout(cleanup, Math.max(60, mounted.timeoutMs + 80))
  })
}
