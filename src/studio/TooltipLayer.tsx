/**
 * Global custom-drawn tooltip controller.
 *
 * Replaces native browser/OS `title` tooltips across an entire document without stripping
 * `title` attributes at rest (preserving accessibility & unit-test contracts). While a
 * control is hovered or keyboard-focused, native tooltip inheritance is suppressed via
 * empty `title=""` (per HTML standard) and observed for live React prop updates, while
 * the styled tooltip renders in the browser Top Layer (`popover="manual"`) above all
 * modals (`<dialog>`) and popovers.
 */

import { useEffect, useId, useRef } from 'react'
import './tooltip.css'

const HOVER_DELAY_MS = 340
const WARM_HANDOFF_DELAY_MS = 70
const WARM_WINDOW_MS = 260
const FOCUS_DELAY_MS = 160
const EXIT_MS = 95
const VIEWPORT_MARGIN = 8
const ANCHOR_GAP = 8
const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta'])

export const TOOLTIP_POPOUT_CSS = `
  .studio-tooltip {
    box-sizing: border-box;
    position: fixed;
    inset: auto;
    margin: 0;
    padding: 6px 10px;
    max-width: min(360px, calc(100vw - 24px));
    font-family: var(--cjk, 'Studio Latin', 'Studio Sans', 'Microsoft YaHei UI', 'PingFang SC', sans-serif);
    font-size: 12px;
    font-weight: 400;
    line-height: 1.45;
    letter-spacing: 0.01em;
    color: var(--chalk, #f3f0ea);
    background: rgb(22 22 26 / 94%);
    backdrop-filter: blur(16px);
    border: 1px solid rgb(255 255 255 / 13%);
    border-radius: 8px;
    box-shadow: 0 12px 30px rgb(0 0 0 / 54%), 0 2px 6px rgb(0 0 0 / 32%);
    white-space: pre-line;
    overflow-wrap: break-word;
    word-break: break-word;
    pointer-events: none;
    user-select: none;
    z-index: 2147483647;
    opacity: 0;
    transform: translate3d(0, 3px, 0) scale(0.985);
    transition: opacity 90ms cubic-bezier(0.4, 0, 1, 1), transform 90ms cubic-bezier(0.4, 0, 1, 1);
  }
  .studio-tooltip[data-placement='top'] {
    transform: translate3d(0, -3px, 0) scale(0.985);
  }
  .studio-tooltip[data-visible='true'] {
    opacity: 1;
    transform: translate3d(0, 0, 0) scale(1);
    transition: opacity 120ms cubic-bezier(0.2, 0.8, 0.2, 1), transform 120ms cubic-bezier(0.2, 0.8, 0.2, 1);
  }
  .studio-tooltip[popover]:not(:popover-open) { display: none; }
  .studio-tooltip:not([popover]):not([data-open='true']) { display: none; }
`

function isElementNode(value: unknown): value is Element {
  return Boolean(value && typeof value === 'object' && (value as Node).nodeType === 1)
}

function closestElement(node: EventTarget | null): Element | null {
  if (!node || typeof node !== 'object') return null
  if (isElementNode(node)) return node
  const parent = (node as Node).parentElement
  return isElementNode(parent) ? parent : null
}

function findTooltipHost(
  start: Element | null,
  suppressed: ReadonlyMap<Element, string>,
): { host: Element; text: string } | null {
  let cursor: Element | null = start
  while (cursor) {
    const saved = suppressed.get(cursor)
    if (saved !== undefined) {
      return saved ? { host: cursor, text: saved } : null
    }
    if (cursor.hasAttribute('title')) {
      const raw = cursor.getAttribute('title')
      // Empty `title=""` stops ancestor tooltip inheritance per HTML specification.
      if (raw === '') return null
      const trimmed = raw?.trim() ?? ''
      return trimmed ? { host: cursor, text: trimmed } : null
    }
    cursor = cursor.parentElement
  }
  return null
}

function canUseNativePopover(node: HTMLDivElement | null): boolean {
  return Boolean(node && typeof node.showPopover === 'function' && typeof node.hidePopover === 'function')
}

export function TooltipLayer({ targetWindow }: { targetWindow?: Window }): React.ReactNode {
  const tipRef = useRef<HTMLDivElement | null>(null)
  const tooltipId = useId()
  const hostWin = targetWindow ?? (typeof window !== 'undefined' ? window : null)
  const supportsPopover = Boolean(hostWin && 'HTMLElement' in hostWin && 'showPopover' in (hostWin as Window & typeof globalThis).HTMLElement.prototype)

  useEffect(() => {
    const win = targetWindow ?? (typeof window !== 'undefined' ? window : null)
    const doc = win?.document ?? null
    const tip = tipRef.current
    if (!win || !doc || !tip) return

    const suppressed = new Map<Element, string>()
    let activeHost: Element | null = null
    let visibleHost: Element | null = null
    let ownedDescribedByHost: Element | null = null
    let showTimer: ReturnType<typeof setTimeout> | null = null
    let hideTimer: ReturnType<typeof setTimeout> | null = null
    let rafId: number | null = null
    let lastHiddenAt = 0

    const clearShowTimer = (): void => {
      if (showTimer !== null) {
        clearTimeout(showTimer)
        showTimer = null
      }
    }

    const clearHideTimer = (): void => {
      if (hideTimer !== null) {
        clearTimeout(hideTimer)
        hideTimer = null
      }
    }

    const clearRaf = (): void => {
      if (rafId !== null) {
        win.cancelAnimationFrame(rafId)
        rafId = null
      }
    }

    const releaseDescribedBy = (): void => {
      if (ownedDescribedByHost) {
        if (ownedDescribedByHost.isConnected && ownedDescribedByHost.getAttribute('aria-describedby') === tooltipId) {
          ownedDescribedByHost.removeAttribute('aria-describedby')
        }
        ownedDescribedByHost = null
      }
    }

    const positionTooltip = (host: Element, text: string): boolean => {
      if (!host.isConnected) return false
      const rect = host.getBoundingClientRect()
      if (rect.width === 0 && rect.height === 0) return false
      if (tip.textContent !== text) {
        tip.textContent = text
      }
      const native = canUseNativePopover(tip)
      if (native) {
        try {
          if (tip.matches(':popover-open')) {
            if (visibleHost !== host) {
              // Re-promote above any modal <dialog>, popover, or fullscreen element opened since last show.
              tip.hidePopover()
              tip.showPopover()
            }
          } else {
            tip.showPopover()
          }
        } catch {
          return false
        }
      } else {
        tip.dataset.open = 'true'
      }

      // Reset coordinates to the viewport origin before measuring so a stale `left` near the
      // right edge cannot constrain shrink-to-fit width and force premature line wrapping.
      tip.style.left = '0px'
      tip.style.top = '0px'

      // Prefer layout `offsetWidth`/`offsetHeight` over `getBoundingClientRect()`: while
      // entering, `.studio-tooltip` has `transform: scale(0.985)`, which shrinks bounding-rect
      // measurements and would otherwise shift placement once the transition reaches scale(1).
      const layoutW = tip.offsetWidth
      const layoutH = tip.offsetHeight
      const fallbackRect = layoutW === 0 || layoutH === 0 ? tip.getBoundingClientRect() : null
      const vw = win.innerWidth || doc.documentElement.clientWidth || 1024
      const vh = win.innerHeight || doc.documentElement.clientHeight || 768
      const tipW = layoutW || fallbackRect?.width || Math.min(360, text.length * 12 + 20)
      const tipH = layoutH || fallbackRect?.height || 30

      let placement: 'bottom' | 'top' = 'bottom'
      let top = rect.bottom + ANCHOR_GAP
      if (top + tipH > vh - VIEWPORT_MARGIN && rect.top - ANCHOR_GAP - tipH >= VIEWPORT_MARGIN) {
        placement = 'top'
        top = rect.top - ANCHOR_GAP - tipH
      } else if (top + tipH > vh - VIEWPORT_MARGIN) {
        top = Math.max(VIEWPORT_MARGIN, vh - VIEWPORT_MARGIN - tipH)
      }
      top = Math.max(VIEWPORT_MARGIN, top)

      const centeredLeft = rect.left + rect.width / 2 - tipW / 2
      const maxLeft = Math.max(VIEWPORT_MARGIN, vw - VIEWPORT_MARGIN - tipW)
      const left = Math.min(Math.max(VIEWPORT_MARGIN, centeredLeft), maxLeft)

      tip.dataset.placement = placement
      tip.style.left = `${Math.round(left)}px`
      tip.style.top = `${Math.round(top)}px`
      return true
    }

    const hide = (immediate = false): void => {
      clearShowTimer()
      clearRaf()
      const wasVisible = visibleHost !== null || tip.dataset.visible === 'true'
      visibleHost = null
      releaseDescribedBy()
      if (wasVisible) lastHiddenAt = Date.now()
      delete tip.dataset.visible

      const finishHide = (): void => {
        hideTimer = null
        if (visibleHost !== null) return
        if (canUseNativePopover(tip)) {
          try {
            if (tip.matches(':popover-open')) tip.hidePopover()
          } catch { /* ignore */ }
        } else {
          delete tip.dataset.open
        }
      }

      clearHideTimer()
      const reduced = Boolean(win.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
      if (immediate || !wasVisible || reduced || !canUseNativePopover(tip)) {
        finishHide()
      } else {
        hideTimer = setTimeout(finishHide, EXIT_MS)
      }
    }

    const showNow = (host: Element, text: string): void => {
      clearHideTimer()
      clearRaf()
      if (!positionTooltip(host, text)) {
        hide(true)
        return
      }
      visibleHost = host
      releaseDescribedBy()
      if (!host.hasAttribute('aria-describedby')) {
        host.setAttribute('aria-describedby', tooltipId)
        ownedDescribedByHost = host
      }
      if (tip.dataset.visible === 'true') return
      const reduced = Boolean(win.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
      if (reduced || !canUseNativePopover(tip)) {
        tip.dataset.visible = 'true'
      } else {
        rafId = win.requestAnimationFrame(() => {
          rafId = null
          if (visibleHost === host && host.isConnected) {
            tip.dataset.visible = 'true'
          }
        })
      }
    }

    const writeTitleSilently = (el: Element, value: string): void => {
      el.setAttribute('title', value)
      // Synchronously drain the MutationRecord produced by our own write so external
      // React updates (including clearing `title=""`) are never confused with suppression.
      observer?.takeRecords()
    }

    const observer = typeof MutationObserver !== 'undefined'
      ? new MutationObserver((records) => {
          for (const record of records) {
            const el = record.target
            if (!isElementNode(el) || !suppressed.has(el)) continue
            const current = el.getAttribute('title')
            const trimmed = current?.trim() ?? ''
            if (current === null || !trimmed) {
              suppressed.delete(el)
              if (el === activeHost || el === visibleHost) {
                activeHost = null
                hide(true)
              }
              continue
            }
            suppressed.set(el, trimmed)
            writeTitleSilently(el, '')
            if (el === visibleHost) {
              positionTooltip(el, trimmed)
            }
          }
        })
      : null

    const reobserve = (): void => {
      if (!observer) return
      observer.disconnect()
      for (const el of suppressed.keys()) {
        if (el.isConnected) {
          observer.observe(el, { attributes: true, attributeFilter: ['title'] })
        }
      }
    }

    const restoreElement = (el: Element, saved: string): void => {
      if (el.isConnected && el.getAttribute('title') === '') {
        writeTitleSilently(el, saved)
      }
    }

    const syncSuppressed = (host: Element | null): void => {
      const keep = new Set<Element>()
      let added = false
      let cursor: Element | null = host
      while (cursor) {
        if (suppressed.has(cursor)) {
          keep.add(cursor)
        } else if (cursor.hasAttribute('title')) {
          const raw = cursor.getAttribute('title')
          const trimmed = raw?.trim() ?? ''
          if (trimmed) {
            suppressed.set(cursor, trimmed)
            writeTitleSilently(cursor, '')
            keep.add(cursor)
            added = true
          }
        }
        cursor = cursor.parentElement
      }

      let removed = false
      for (const [el, saved] of [...suppressed.entries()]) {
        if (!keep.has(el) || !el.isConnected) {
          restoreElement(el, saved)
          suppressed.delete(el)
          removed = true
        }
      }
      if (added || removed) reobserve()
    }

    const activate = (host: Element | null, text: string | null, delayMs: number): void => {
      if (!host || !text) {
        if (activeHost !== null || visibleHost !== null) {
          activeHost = null
          syncSuppressed(null)
          hide(false)
        }
        return
      }
      syncSuppressed(host)
      const latestText = suppressed.get(host) ?? text
      if (host === activeHost) {
        if (visibleHost === host && tip.textContent !== latestText) {
          positionTooltip(host, latestText)
        }
        return
      }
      activeHost = host
      clearShowTimer()
      const warm = visibleHost !== null || (Date.now() - lastHiddenAt <= WARM_WINDOW_MS)
      const wait = warm ? Math.min(delayMs, WARM_HANDOFF_DELAY_MS) : delayMs
      if (visibleHost !== null) {
        showNow(host, latestText)
        return
      }
      showTimer = setTimeout(() => {
        showTimer = null
        if (activeHost !== host || !host.isConnected) return
        const currentText = suppressed.get(host) ?? latestText
        if (!currentText) return
        showNow(host, currentText)
      }, wait)
    }

    const resolvePointerHost = (event: PointerEvent | MouseEvent): { host: Element; text: string } | null => {
      let start = closestElement(event.target)
      // Disabled controls (e.g. `<button disabled>`) do not emit pointer events themselves;
      // hit-testing the pointer coordinates lets us both suppress their native tooltip and render ours.
      if (typeof doc.elementFromPoint === 'function' && Number.isFinite(event.clientX) && Number.isFinite(event.clientY)) {
        const hit = doc.elementFromPoint(event.clientX, event.clientY)
        if (hit && hit !== tip && !tip.contains(hit)) {
          start = hit
        }
      }
      if (!start || start === tip || tip.contains(start)) return null
      return findTooltipHost(start, suppressed)
    }

    const onPointerMove = (event: PointerEvent): void => {
      if (event.pointerType === 'touch') return
      if (event.buttons !== 0) {
        if (visibleHost !== null || activeHost !== null) {
          activeHost = null
          syncSuppressed(null)
          hide(true)
        }
        return
      }
      const found = resolvePointerHost(event)
      if (!found) {
        activate(null, null, 0)
        return
      }
      activate(found.host, found.text, HOVER_DELAY_MS)
    }

    const onPointerOver = (event: PointerEvent): void => {
      if (event.pointerType === 'touch' || event.buttons !== 0) return
      const found = resolvePointerHost(event)
      if (!found) {
        activate(null, null, 0)
        return
      }
      activate(found.host, found.text, HOVER_DELAY_MS)
    }

    const onPointerDown = (): void => {
      clearShowTimer()
      if (visibleHost !== null) hide(true)
    }

    const onFocusIn = (event: FocusEvent): void => {
      const target = closestElement(event.target)
      if (!target) return
      let focusVisible = false
      try { focusVisible = target.matches(':focus-visible') } catch { focusVisible = false }
      if (!focusVisible) return
      const found = findTooltipHost(target, suppressed)
      if (!found) {
        activate(null, null, 0)
        return
      }
      activate(found.host, found.text, FOCUS_DELAY_MS)
    }

    const onFocusOut = (): void => {
      if (activeHost !== null || visibleHost !== null) {
        activeHost = null
        syncSuppressed(null)
        hide(true)
      }
    }

    const onKeyDown = (event: KeyboardEvent): void => {
      if (MODIFIER_KEYS.has(event.key)) return
      if (visibleHost !== null || showTimer !== null) {
        clearShowTimer()
        hide(true)
      }
    }

    const onDismiss = (): void => {
      if (activeHost !== null || visibleHost !== null || showTimer !== null) {
        activeHost = null
        syncSuppressed(null)
        hide(true)
      }
    }

    const onScroll = (event: Event): void => {
      const host = visibleHost ?? activeHost
      if (!host) return
      const target = event.target
      // Ignore unrelated background scrollers (e.g. live chat auto-scroll while hovering controls)
      // so they neither kill the active tooltip nor restore native `title` under a stationary cursor.
      const affectsHost = target === doc
        || target === doc.documentElement
        || target === doc.body
        || (isElementNode(target) && target.contains(host))
      if (!affectsHost) return
      activeHost = null
      hide(true)
    }

    const onWheel = (): void => {
      if (visibleHost !== null || showTimer !== null) {
        clearShowTimer()
        hide(true)
      }
    }

    const onToggle = (event: Event): void => {
      if (event.target === tip) return
      if (visibleHost !== null || showTimer !== null) {
        clearShowTimer()
        hide(true)
      }
    }

    const onVisibilityChange = (): void => {
      if (doc.hidden) onDismiss()
    }

    doc.addEventListener('pointerover', onPointerOver, true)
    doc.addEventListener('pointermove', onPointerMove, true)
    doc.addEventListener('pointerdown', onPointerDown, true)
    doc.addEventListener('focusin', onFocusIn, true)
    doc.addEventListener('focusout', onFocusOut, true)
    doc.addEventListener('keydown', onKeyDown, true)
    doc.addEventListener('wheel', onWheel, { capture: true, passive: true })
    doc.addEventListener('scroll', onScroll, { capture: true, passive: true })
    doc.addEventListener('toggle', onToggle, true)
    doc.addEventListener('fullscreenchange', onDismiss)
    doc.addEventListener('mouseleave', onDismiss)
    doc.addEventListener('visibilitychange', onVisibilityChange)
    win.addEventListener('blur', onDismiss)
    win.addEventListener('resize', onDismiss)

    return () => {
      doc.removeEventListener('pointerover', onPointerOver, true)
      doc.removeEventListener('pointermove', onPointerMove, true)
      doc.removeEventListener('pointerdown', onPointerDown, true)
      doc.removeEventListener('focusin', onFocusIn, true)
      doc.removeEventListener('focusout', onFocusOut, true)
      doc.removeEventListener('keydown', onKeyDown, true)
      doc.removeEventListener('wheel', onWheel, true)
      doc.removeEventListener('scroll', onScroll, true)
      doc.removeEventListener('toggle', onToggle, true)
      doc.removeEventListener('fullscreenchange', onDismiss)
      doc.removeEventListener('mouseleave', onDismiss)
      doc.removeEventListener('visibilitychange', onVisibilityChange)
      win.removeEventListener('blur', onDismiss)
      win.removeEventListener('resize', onDismiss)
      observer?.disconnect()
      for (const [el, saved] of [...suppressed.entries()]) {
        restoreElement(el, saved)
      }
      suppressed.clear()
      hide(true)
    }
  }, [targetWindow, tooltipId])

  return (
    <div
      ref={tipRef}
      id={tooltipId}
      className="studio-tooltip"
      role="tooltip"
      popover={supportsPopover ? 'manual' : undefined}
    />
  )
}
