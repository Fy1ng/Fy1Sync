/**
 * The handful of controls the studio is built from. Each keeps the native element it
 * stands in for (checkbox, radio group, button) so keyboard and screen readers get the
 * real thing; only the drawing is ours.
 */

import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import {
  applyScrollOffsets,
  canAnimateElement,
  cancelSlotGhost,
  cloneVisualChildrenInto,
  EASE_EXIT,
  EASE_OUT,
  measureRelativeBox,
  prefersReducedMotion,
  scheduleSlotGhost,
  type RelativeBox,
} from './motion'

/** Chromium has native popovers; jsdom (the unit tests) does not, and gets plain toggling. */
const NATIVE_POPOVER = typeof HTMLElement !== 'undefined' && 'showPopover' in HTMLElement.prototype
const POPOVER_EXIT_MS = 120
const SHEET_EXIT_MS = 130
const HANDOFF_WINDOW_MS = 120

const lastSlidingRectByKey = new Map<string, { box: RelativeBox; at: number }>()

/**
 * Measures the active tab/option inside a `position: relative` container so a sliding pill or
 * underline glides smoothly between items without flying in from (0, 0) on initial mount or
 * jittering during container resizes.
 */
export function useSlidingIndicator(
  containerRef: React.RefObject<HTMLElement | null>,
  activeKey: string | number | null,
  measureDeps: readonly unknown[] = [],
  handoffKey?: string,
): { box: RelativeBox | null; animate: boolean } {
  const [state, setState] = useState<{ box: RelativeBox | null; animate: boolean }>({ box: null, animate: false })
  const lastBoxRef = useRef<RelativeBox | null>(null)
  const lastKeyRef = useRef<string | number | null>(activeKey)
  const rafRef = useRef<number | null>(null)
  const hasMeasuredRef = useRef(false)

  const readActiveBox = useCallback((): RelativeBox | null => {
    const container = containerRef.current
    if (!container || activeKey === null) return null
    const target = container.querySelector<HTMLElement>('[data-slide-active="true"]')
    if (!target) return null
    return measureRelativeBox(target, container)
  }, [containerRef, activeKey])

  useLayoutEffect(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
    const nextBox = readActiveBox()
    const keyChanged = lastKeyRef.current !== activeKey
    lastKeyRef.current = activeKey

    if (!nextBox) {
      lastBoxRef.current = null
      setState(prev => (prev.box === null && !prev.animate ? prev : { box: null, animate: false }))
      return
    }

    if (!hasMeasuredRef.current) {
      hasMeasuredRef.current = true
      if (handoffKey && !prefersReducedMotion()) {
        const handoff = lastSlidingRectByKey.get(handoffKey)
        lastSlidingRectByKey.delete(handoffKey)
        if (handoff && performance.now() - handoff.at <= HANDOFF_WINDOW_MS) {
          const moved = Math.abs(handoff.box.top - nextBox.top) > 0.5
            || Math.abs(handoff.box.left - nextBox.left) > 0.5
            || Math.abs(handoff.box.width - nextBox.width) > 0.5
            || Math.abs(handoff.box.height - nextBox.height) > 0.5
          if (moved) {
            lastBoxRef.current = handoff.box
            setState({ box: handoff.box, animate: false })
            rafRef.current = requestAnimationFrame(() => {
              rafRef.current = null
              lastBoxRef.current = nextBox
              setState({ box: nextBox, animate: true })
            })
            return
          }
        }
      }
      lastBoxRef.current = nextBox
      setState({ box: nextBox, animate: false })
      return
    }

    lastBoxRef.current = nextBox
    setState({ box: nextBox, animate: keyChanged && !prefersReducedMotion() })
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeKey, readActiveBox, handoffKey, ...measureDeps])

  useEffect(() => {
    const container = containerRef.current
    if (!container || typeof ResizeObserver === 'undefined') return
    const sync = (): void => {
      const nextBox = readActiveBox()
      if (!nextBox) return
      const prev = lastBoxRef.current
      if (prev && Math.abs(prev.left - nextBox.left) < 0.5 && Math.abs(prev.top - nextBox.top) < 0.5
        && Math.abs(prev.width - nextBox.width) < 0.5 && Math.abs(prev.height - nextBox.height) < 0.5) {
        return
      }
      lastBoxRef.current = nextBox
      setState({ box: nextBox, animate: false })
    }
    const observer = new ResizeObserver(sync)
    observer.observe(container)
    const active = container.querySelector<HTMLElement>('[data-slide-active="true"]')
    if (active) observer.observe(active)
    return () => observer.disconnect()
  }, [containerRef, readActiveBox, activeKey])

  useEffect(() => () => {
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current)
    if (handoffKey && lastBoxRef.current) {
      lastSlidingRectByKey.set(handoffKey, { box: lastBoxRef.current, at: performance.now() })
    }
  }, [handoffKey])

  return state
}

/**
 * An anchored panel on the browser's own popover: it sits in the top layer, closes on an
 * outside click or Escape (the innermost one first), and is placed against its trigger with
 * CSS anchor positioning, flipping to stay on screen. It replaces a hand-rolled outside-click
 * hook whose trigger had to dodge a close-and-reopen race with a 120 ms timer.
 *
 * Its content mounts only while open. `anchor` places a panel opened from code (no trigger
 * pointing at it) against that element.
 */
export function Popover({ id, open, onOpen, onClose, anchor = null, anchorRef, mode = 'auto', instantClose = false, className = '', children, label }: {
  id?: string
  open: boolean
  /** The browser opened it, from a trigger whose `popoverTarget` names this `id`. */
  onOpen?: () => void
  onClose: () => void
  anchor?: HTMLElement | null
  anchorRef?: React.RefObject<HTMLElement | null>
  /** `manual` keeps the popover open underneath modal `<dialog>` sheets (e.g. LiveSearchSheet) while still dismissing on Escape or outside clicks when no dialog is above it. */
  mode?: 'auto' | 'manual'
  /** Skip the exit-transition hold (e.g. when a virtualized anchor has already detached from DOM). */
  instantClose?: boolean
  className?: string
  label: string
  children: React.ReactNode
}): React.ReactNode {
  const ref = useRef<HTMLDivElement | null>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  // Retain children for the short native discrete exit transition so the popover fades out with
  // its content intact rather than flashing an empty box; remount fresh on every open via `openSeq`.
  const [lifecycle, setLifecycle] = useState<{ prevOpen: boolean; closing: boolean; openSeq: number }>({
    prevOpen: open,
    closing: false,
    openSeq: open ? 1 : 0,
  })
  let { closing, openSeq } = lifecycle
  if (open !== lifecycle.prevOpen) {
    if (open) {
      openSeq = lifecycle.openSeq + 1
      closing = false
    } else {
      closing = !instantClose && NATIVE_POPOVER && !prefersReducedMotion()
    }
    setLifecycle({ prevOpen: open, closing, openSeq })
  } else if (!open && closing && instantClose) {
    closing = false
    setLifecycle({ prevOpen: open, closing: false, openSeq })
  }

  useLayoutEffect(() => {
    const node = ref.current
    if (!node || !NATIVE_POPOVER) return
    const shown = node.matches(':popover-open')
    const effectiveAnchor = anchor ?? anchorRef?.current ?? null
    if (open && !shown) node.showPopover(effectiveAnchor ? { source: effectiveAnchor } : undefined)
    else if (!open && shown) node.hidePopover()
  }, [open, anchor, anchorRef])

  useEffect(() => {
    if (!open || mode !== 'manual') return
    const hasOpenAutoPopover = (): boolean => {
      if (!NATIVE_POPOVER) return false
      try {
        return document.querySelector('[popover=""]:popover-open, [popover="auto" i]:popover-open, [popover="hint" i]:popover-open') !== null
      } catch {
        return false
      }
    }
    const escapedId = id
      ? (typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(id) : id.replace(/["\\]/g, '\\$&'))
      : null
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      if (document.querySelector('dialog[open]') || hasOpenAutoPopover()) return
      event.preventDefault()
      event.stopPropagation()
      onCloseRef.current()
    }
    const onPointerDown = (event: PointerEvent): void => {
      const node = ref.current
      const target = event.target
      if (!node || !(target instanceof Node)) return
      if (node.contains(target)) return
      if (document.querySelector('dialog[open]') || hasOpenAutoPopover()) return
      if (target instanceof Element) {
        if (target.closest('.pop')) return
        if (target.closest('[data-keep-manual-popover="true"]')) return
        if (escapedId && target.closest(`[popovertarget="${escapedId}"]`)) return
      }
      const triggerNode = anchor ?? anchorRef?.current ?? null
      if (triggerNode?.contains(target)) return
      onCloseRef.current()
    }
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('pointerdown', onPointerDown, true)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('pointerdown', onPointerDown, true)
    }
  }, [anchor, anchorRef, id, mode, open])

  useEffect(() => {
    if (open || !closing) return
    const timer = setTimeout(() => {
      setLifecycle(current => (current.closing && !current.prevOpen ? { ...current, closing: false } : current))
    }, POPOVER_EXIT_MS + 40)
    return () => clearTimeout(timer)
  }, [open, closing])

  const mounted = open || closing
  return (
    // Without native popovers (jsdom) the attribute alone would hide the panel for good.
    <div ref={ref} id={id} popover={NATIVE_POPOVER ? mode : undefined} className={`pop ${className}`.trim()} role="dialog" aria-label={label}
      data-open={open || undefined}
      data-popover-open={open ? 'true' : undefined}
      inert={!open && closing ? true : undefined}
      onTransitionEnd={(event) => {
        if (!open && closing && event.target === ref.current && event.propertyName === 'opacity') {
          setLifecycle(current => (current.closing && !current.prevOpen ? { ...current, closing: false } : current))
        }
      }}
      onToggle={(event) => {
        const shown = event.newState === 'open'
        if (shown && !open) onOpen?.()
        else if (!shown && open) onClose()
      }}
      onKeyDown={NATIVE_POPOVER || mode === 'manual' ? undefined : (event) => { if (event.key === 'Escape') { event.stopPropagation(); onClose() } }}>
      {mounted && <Fragment key={openSeq}>{children}</Fragment>}
    </div>
  )
}

/**
 * Open state plus the wiring for one trigger and its `Popover`: spread `trigger` on the
 * button and `popover` on the panel. The trigger names the panel (`popoverTarget`), so the
 * browser toggles it and knows a click on it is not an outside click.
 */
export function usePopover(): {
  open: boolean
  close: () => void
  trigger: { popoverTarget?: string; onClick?: () => void; 'aria-expanded': boolean }
  popover: { id: string; open: boolean; onOpen: () => void; onClose: () => void }
} {
  const id = useId()
  const [open, setOpen] = useState(false)
  const close = useCallback(() => setOpen(false), [])
  const show = useCallback(() => setOpen(true), [])
  const toggle = useCallback(() => setOpen((value) => !value), [])
  return {
    open,
    close,
    trigger: NATIVE_POPOVER ? { popoverTarget: id, 'aria-expanded': open } : { onClick: toggle, 'aria-expanded': open },
    popover: { id, open, onOpen: show, onClose: close },
  }
}

/** Trigger props for a popover whose open state lives elsewhere (see `usePopover`). */
export function popoverTrigger(id: string, open: boolean, toggle: () => void): { popoverTarget?: string; onClick?: () => void; 'aria-expanded': boolean } {
  return NATIVE_POPOVER ? { popoverTarget: id, 'aria-expanded': open } : { onClick: toggle, 'aria-expanded': open }
}

export function Switch({ checked, onChange, label, ariaLabel, disabled = false, detail }: {
  checked: boolean
  onChange: (checked: boolean) => void
  label: string
  ariaLabel?: string
  disabled?: boolean
  detail?: string
}): React.ReactNode {
  const bare = !label && !detail
  return (
    <label className={`switch ${disabled ? 'is-disabled' : ''} ${bare ? 'is-bare' : ''}`.trim()}>
      {!bare && (
        <span className="switch-text">
          {label}
          {detail && <small>{detail}</small>}
        </span>
      )}
      <input type="checkbox" role="switch" aria-label={ariaLabel} checked={checked} disabled={disabled} onChange={(event) => onChange(event.target.checked)} />
      <span className="switch-track" aria-hidden="true" />
    </label>
  )
}

export function Segmented<T extends string | number>({ value, options, onChange, label, disabled = false }: {
  value: T
  options: { value: T; label: string }[]
  onChange: (value: T) => void
  label: string
  disabled?: boolean
}): React.ReactNode {
  const name = useId()
  const containerRef = useRef<HTMLDivElement | null>(null)
  const optionsSignature = options.map(option => `${String(option.value)}:${option.label}`).join('|')
  const { box, animate } = useSlidingIndicator(containerRef, String(value), [optionsSignature])
  return (
    <div
      ref={containerRef}
      className={`seg ${disabled ? 'is-disabled' : ''}`.trim()}
      role="radiogroup"
      aria-label={label}
      aria-disabled={disabled || undefined}
      data-sliding={box ? 'true' : undefined}
    >
      {box && (
        <span
          className="seg-thumb"
          aria-hidden="true"
          data-animate={animate ? 'true' : undefined}
          style={{
            width: `${box.width}px`,
            height: `${box.height}px`,
            transform: `translate3d(${box.left}px, ${box.top}px, 0)`,
          }}
        />
      )}
      {options.map((option) => {
        const active = option.value === value
        return (
          <label
            key={String(option.value)}
            className={active ? 'is-on' : undefined}
            data-slide-active={active ? 'true' : undefined}
          >
            <input type="radio" name={name} checked={active} disabled={disabled}
              onChange={() => onChange(option.value)} />
            {option.label}
          </label>
        )
      })}
    </div>
  )
}

/** A labelled slider with its value on the right; `--fill` paints the travelled part. */
export function Range({ label, value, min, max, step, unit = '', format, onChange, disabled = false }: {
  label: string; value: number; min: number; max: number; step: number; unit?: string
  format?: (value: number) => string
  onChange: (value: number) => void
  disabled?: boolean
}): React.ReactNode {
  return (
    <label className={`range ${disabled ? 'is-disabled' : ''}`.trim()}>
      <span className="range-head">
        <span>{label}</span>
        <span className="num">{format ? format(value) : `${value}${unit}`}</span>
      </span>
      <input type="range" min={min} max={max} step={step} value={value} aria-label={label} disabled={disabled}
        style={{ '--fill': `${((value - min) / (max - min)) * 100}%` } as React.CSSProperties}
        onChange={(event) => onChange(Number(event.target.value))} />
    </label>
  )
}

/**
 * A button that repeats while held, using the latest action when modifiers change.
 */
export function HoldButton({ onStep, className, children, label, disabled = false, title, onPointerEnter }: {
  onStep: (held: number, modifiers?: { shiftKey: boolean }) => void
  className?: string
  children: React.ReactNode
  label: string
  disabled?: boolean
  title?: string
  onPointerEnter?: React.PointerEventHandler<HTMLButtonElement>
}): React.ReactNode {
  const latestStep = useRef(onStep)
  latestStep.current = onStep
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const count = useRef(0)
  const fromPointer = useRef(false)
  const stop = useCallback(() => {
    if (timer.current) clearTimeout(timer.current)
    timer.current = null
    count.current = 0
  }, [])
  useEffect(() => stop, [stop])
  useEffect(() => { if (disabled) stop() }, [disabled, stop])
  useEffect(() => {
    const cancel = (): void => { stop(); fromPointer.current = false }
    window.addEventListener('blur', cancel)
    return () => window.removeEventListener('blur', cancel)
  }, [stop])
  const repeat = (): void => {
    timer.current = setTimeout(() => {
      count.current += 1
      latestStep.current(count.current)
      repeat()
    }, count.current === 0 ? 420 : Math.max(60, 160 - count.current * 6))
  }
  return (
    <button
      type="button"
      className={className}
      aria-label={label}
      title={title ?? label}
      disabled={disabled}
      onPointerEnter={onPointerEnter}
      onPointerDown={(event) => {
        if (event.button !== 0) return
        event.currentTarget.setPointerCapture?.(event.pointerId)
        fromPointer.current = true
        latestStep.current(0, { shiftKey: event.shiftKey })
        repeat()
      }}
      onPointerUp={stop}
      onPointerCancel={() => { stop(); fromPointer.current = false }}
      onLostPointerCapture={stop}
      onClick={(event) => {
        // Pointer presses already stepped on pointerdown; this is keyboard activation.
        if (fromPointer.current) { fromPointer.current = false; return }
        latestStep.current(0, { shiftKey: event.shiftKey })
      }}
    >
      {children}
    </button>
  )
}

/**
 * Tabs down the left with the chosen pane beside them. Up/Down move between tabs the way a
 * vertical tab list should; `aside` sits under the list for facts about the whole section.
 */
export interface SideTabNavigation<T extends string> {
  label: string
  tabs: { id: T; label: string; icon?: React.ReactNode; badge?: React.ReactNode }[]
  value: T
  onChange: (id: T) => void
}

export function SideTabs<T extends string, P extends string = never>({ label, tabs, value, onChange, aside, children, parentNavigation }: SideTabNavigation<T> & {
  aside?: React.ReactNode
  children: React.ReactNode
  /** A platform and its pages share one sidebar; the pages expand below that platform. */
  parentNavigation?: SideTabNavigation<P>
}): React.ReactNode {
  const base = useId()
  const panelRef = useRef<HTMLDivElement | null>(null)
  const panelAnimRef = useRef<Animation | null>(null)
  const current = tabs.find((tab) => tab.id === value) ?? tabs[0]
  const selectedParent = parentNavigation?.tabs.find(tab => tab.id === parentNavigation.value) ?? parentNavigation?.tabs[0]
  const panelKey = `${selectedParent?.id ?? ''}:${current?.id ?? ''}`
  const prevPanelKeyRef = useRef(panelKey)

  useLayoutEffect(() => {
    if (prevPanelKeyRef.current === panelKey) return
    prevPanelKeyRef.current = panelKey
    const node = panelRef.current
    if (!node || !canAnimateElement(node)) return
    panelAnimRef.current?.cancel()
    panelAnimRef.current = node.animate(
      [
        { opacity: 0.45, transform: 'translateY(4px)' },
        { opacity: 1, transform: 'translateY(0)' },
      ],
      { duration: 150, easing: EASE_OUT },
    )
    const active = panelAnimRef.current
    const clear = (): void => { if (panelAnimRef.current === active) panelAnimRef.current = null }
    active.onfinish = clear
    active.oncancel = clear
  }, [panelKey])

  useEffect(() => () => { panelAnimRef.current?.cancel() }, [])

  const navigation = <SideTabList id={base} label={label} tabs={tabs} value={value} onChange={onChange} panelId={`${base}-panel`} />
  const panel = <div ref={panelRef} className={parentNavigation ? 'side-subpanel' : 'side-panel'} id={`${base}-panel`} role="tabpanel" aria-labelledby={current ? `${base}-${current.id}` : undefined}>
    {children}
  </div>
  return (
    <div className="side-tabs">
      <div className="side-nav">
        {parentNavigation
          ? <SideTabList {...parentNavigation} id={`${base}-platform`} panelId={`${base}-platform-panel`}>
            <div className="side-subnav">{navigation}</div>
          </SideTabList>
          : navigation}
        {aside && <div className="side-aside">{aside}</div>}
      </div>
      {parentNavigation
        ? <div className="side-panel" id={`${base}-platform-panel`} role="tabpanel" aria-labelledby={selectedParent ? `${base}-platform-${selectedParent.id}` : undefined}>{panel}</div>
        : panel}
    </div>
  )
}

function SideTabList<T extends string>({ id, label, tabs, value, onChange, panelId, children }: SideTabNavigation<T> & {
  id: string
  panelId: string
  children?: React.ReactNode
}): React.ReactNode {
  const listRef = useRef<HTMLDivElement | null>(null)
  const current = tabs.find(tab => tab.id === value) ?? tabs[0]
  const tabsSignature = tabs.map(tab => tab.id).join('|')
  const { box, animate } = useSlidingIndicator(listRef, current?.id ?? null, [tabsSignature, Boolean(children)], `sidetab:${label}`)
  const move = (event: React.KeyboardEvent<HTMLElement>): void => {
    if (!current || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    event.stopPropagation()
    const index = tabs.findIndex(tab => tab.id === current.id)
    const step = event.key === 'ArrowDown' ? 1 : -1
    const next = event.key === 'Home' ? tabs[0]! : event.key === 'End' ? tabs[tabs.length - 1]! : tabs[(index + step + tabs.length) % tabs.length]!
    const scope = event.currentTarget.closest('[role="dialog"]') ?? document
    onChange(next.id)
    const target = document.getElementById(`${id}-${next.id}`)
    target?.focus()
    // Switching platforms can replace the nested layout, so restore focus after that mount.
    requestAnimationFrame(() => {
      if (target?.isConnected) return
      const list = [...scope.querySelectorAll<HTMLElement>('[role="tablist"]')].find(node => node.getAttribute('aria-label') === label)
      list?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus()
    })
  }
  return (
    <div ref={listRef} role="tablist" aria-orientation="vertical" aria-label={label} data-sliding={box ? 'true' : undefined} onKeyDown={move}>
      {box && (
        <span
          className="side-tab-indicator"
          aria-hidden="true"
          data-animate={animate ? 'true' : undefined}
          style={{
            width: `${box.width}px`,
            height: `${box.height}px`,
            transform: `translate3d(${box.left}px, ${box.top}px, 0)`,
          }}
        />
      )}
      {tabs.map(tab => {
        const active = tab.id === current?.id
        return (
          <div key={tab.id} role="presentation" className="side-tab-group">
            <button id={`${id}-${tab.id}`} type="button" role="tab" aria-selected={active}
              tabIndex={active ? 0 : -1} aria-controls={panelId}
              className={active ? 'is-on' : undefined}
              data-slide-active={active ? 'true' : undefined}
              onClick={() => onChange(tab.id)}>
              {tab.icon}
              <span className="side-tab-label">{tab.label}</span>
              {tab.badge}
            </button>
            {active && children}
          </div>
        )
      })}
    </div>
  )
}

/**
 * A full-window workspace with a title, for the screens that are not about watching.
 *
 * A modal `<dialog>`: the browser traps focus inside it, makes the page behind inert, closes
 * it on Escape or a click on the backdrop, and puts focus back where it was when it closes.
 */
function isOutsideElementBox(node: Element, clientX: number, clientY: number): boolean {
  const rect = node.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) return false
  return clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom
}

/**
 * Detects an open light-dismissable (`auto`/`hint`) popover while explicitly ignoring `manual`
 * popovers (such as `NotificationCenter`) so active notifications never block Sheet backdrop clicks.
 */
function hasOpenLightDismissPopover(dialog: HTMLElement): boolean {
  if (NATIVE_POPOVER) {
    try {
      return document.querySelector('[popover=""]:popover-open, [popover="auto" i]:popover-open, [popover="hint" i]:popover-open') !== null
    } catch {
      return false
    }
  }
  return dialog.querySelector('[data-popover-open="true"]:not([popover="manual" i])') !== null
}

function isFocusableTrigger(el: HTMLElement | null): el is HTMLElement {
  if (!el || !el.isConnected) return false
  if (el.closest('[inert], [hidden]')) return false
  if ('disabled' in el && (el as HTMLButtonElement).disabled) return false
  return true
}

export function Sheet({ title, onClose, onEscape, headerActions, children, wide = false }: {
  title: string
  onClose: () => void
  /** Return true to consume Escape internally (e.g. step back from a sub-view) without closing the sheet. */
  onEscape?: () => boolean | void
  /** Optional controls rendered directly to the left of the close button in the sheet header. */
  headerActions?: React.ReactNode
  children: React.ReactNode
  wide?: boolean
}): React.ReactNode {
  const ref = useRef<HTMLDialogElement | null>(null)
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  const escapeRef = useRef(onEscape)
  escapeRef.current = onEscape
  const wideRef = useRef(wide)
  wideRef.current = wide
  const lastRectRef = useRef<{ left: number; top: number; width: number; height: number } | null>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const unmountingRef = useRef(false)
  const ignoredNativeCloseCountRef = useRef(0)
  const backdropGestureRef = useRef<{ pointerId: number; armed: boolean } | null>(null)
  // The content mounts once the dialog is open, so an autoFocus inside it lands.
  const [shown, setShown] = useState(false)
  useLayoutEffect(() => {
    const node = ref.current
    if (!node) return
    unmountingRef.current = false
    const activeAtOpen = document.activeElement
    previousFocusRef.current = activeAtOpen instanceof HTMLElement && !node.contains(activeAtOpen)
      ? activeAtOpen
      : null
    const studioHost = node.closest<HTMLElement>('.studio') ?? document.body
    // Opening a new sheet (or StrictMode remount) synchronously cancels any exiting sheet ghost.
    cancelSlotGhost(studioHost, 'sheet')
    if (typeof node.showModal === 'function') {
      if (!node.open) node.showModal()
      // Start on the sheet itself rather than on its close button.
      node.focus({ preventScroll: true })
    } else node.setAttribute('open', '')
    const captureRect = (): void => {
      const rect = node.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0) {
        lastRectRef.current = { left: rect.left, top: rect.top, width: rect.width, height: rect.height }
      }
    }
    captureRect()
    let observer: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(captureRect)
      observer.observe(node)
    }
    setShown(true)
    return () => {
      unmountingRef.current = true
      backdropGestureRef.current = null
      observer?.disconnect()
      const restoreFocus = (): void => {
        const prev = previousFocusRef.current
        const currentActive = document.activeElement
        const needsRestore = !currentActive || currentActive === document.body || node.contains(currentActive)
        if (needsRestore && isFocusableTrigger(prev)) {
          try { prev.focus({ preventScroll: true }) } catch { /* Ignore unfocusable target. */ }
        }
      }
      const closeModalWithoutCallback = (): void => {
        if (node.open && typeof node.close === 'function') {
          // Track programmatic cleanup closes so a queued native `close` event arriving after
          // React 19 StrictMode synchronously reopens the same `<dialog>` never invokes `onClose`.
          ignoredNativeCloseCountRef.current += 1
          try { node.close() } catch { ignoredNativeCloseCountRef.current = Math.max(0, ignoredNativeCloseCountRef.current - 1) }
        }
        restoreFocus()
      }
      if (!canAnimateElement(node) || typeof node.showModal !== 'function' || !studioHost.isConnected) {
        closeModalWithoutCallback()
        return
      }
      // Capture live geometry, lockstep-paired DOM clone, and scroll offsets BEFORE closing `<dialog>`.
      const liveRect = node.open ? node.getBoundingClientRect() : null
      const rect = liveRect && liveRect.width > 0 && liveRect.height > 0 ? liveRect : lastRectRef.current
      if (!rect || rect.width <= 0 || rect.height <= 0) {
        closeModalWithoutCallback()
        return
      }
      const cardClone = document.createElement('div')
      cardClone.className = `sheet-exit-card${wideRef.current ? ' is-wide' : ''}`
      cardClone.style.left = `${rect.left}px`
      cardClone.style.top = `${rect.top}px`
      cardClone.style.width = `${rect.width}px`
      cardClone.style.height = `${rect.height}px`
      const scrollPairs = cloneVisualChildrenInto(node, cardClone, {
        // NotificationCenter portals into the top modal <dialog>; never clone live notices into a sheet ghost.
        skipChild: (child) => child instanceof Element
          && (child.hasAttribute('data-notice-center') || child.classList.contains('notice-sr-only')),
      })
      closeModalWithoutCallback()
      scheduleSlotGhost(studioHost, 'sheet', () => {
        // Never overlap a newly opened sheet or modal.
        if (document.querySelector('dialog.sheet[open]')) return null
        const layer = document.createElement('div')
        layer.className = 'sheet-exit-ghost'
        layer.setAttribute('aria-hidden', 'true')
        layer.setAttribute('data-notice-center', 'ghost')
        ;(layer as HTMLElement & { inert?: boolean }).inert = true
        if (NATIVE_POPOVER) layer.setAttribute('popover', 'manual')
        const backdrop = document.createElement('div')
        backdrop.className = 'sheet-exit-backdrop'
        layer.append(backdrop, cardClone)
        studioHost.appendChild(layer)
        if (NATIVE_POPOVER) {
          try { layer.showPopover() } catch { /* Fall back to fixed stacking. */ }
        }
        // Restore exact scroll offsets after layout exists so scrolled sheets never snap back to top.
        applyScrollOffsets(scrollPairs)
        const backdropAnim = backdrop.animate(
          [{ opacity: 1 }, { opacity: 0 }],
          { duration: SHEET_EXIT_MS, easing: EASE_EXIT, fill: 'forwards' },
        )
        const cardAnim = cardClone.animate(
          [
            { opacity: 1, transform: 'translateY(0) scale(1)' },
            { opacity: 0, transform: 'translateY(6px) scale(0.985)' },
          ],
          { duration: SHEET_EXIT_MS, easing: EASE_EXIT, fill: 'forwards' },
        )
        return {
          root: layer,
          animations: [backdropAnim, cardAnim],
          timeoutMs: SHEET_EXIT_MS,
          onCleanup: () => {
            if (NATIVE_POPOVER) {
              try { if (layer.matches(':popover-open')) layer.hidePopover() } catch { /* Ignore */ }
            }
          },
        }
      })
    }
  }, [])
  return (
    <dialog
      ref={ref}
      tabIndex={-1}
      className={`sheet ${wide ? 'is-wide' : ''}`.trim()}
      role="dialog"
      aria-label={title}
      closedby="closerequest"
      onCancel={(event) => {
        if (event.target !== event.currentTarget || event.defaultPrevented) return
        // Keep `<dialog>` open during React's synchronous unmount so Escape plays the exact same
        // zero-flash exit animation as clicking the close button.
        event.preventDefault()
        if (escapeRef.current?.() === true) return
        closeRef.current()
      }}
      onPointerDown={(event) => {
        const node = ref.current
        if (
          event.button === 0
          && node
          && event.target === event.currentTarget
          && isOutsideElementBox(node, event.clientX, event.clientY)
          && !hasOpenLightDismissPopover(node)
        ) {
          backdropGestureRef.current = { pointerId: event.pointerId, armed: false }
        } else {
          backdropGestureRef.current = null
        }
      }}
      onPointerUp={(event) => {
        const node = ref.current
        const gesture = backdropGestureRef.current
        if (
          gesture
          && gesture.pointerId === event.pointerId
          && node
          && event.target === event.currentTarget
          && isOutsideElementBox(node, event.clientX, event.clientY)
        ) {
          gesture.armed = true
        } else {
          backdropGestureRef.current = null
        }
      }}
      onPointerCancel={() => {
        backdropGestureRef.current = null
      }}
      onClick={(event) => {
        const node = ref.current
        const gesture = backdropGestureRef.current
        backdropGestureRef.current = null
        if (
          gesture?.armed
          && node
          && event.target === event.currentTarget
          && isOutsideElementBox(node, event.clientX, event.clientY)
        ) {
          closeRef.current()
        }
      }}
      onClose={(event) => {
        // React dispatches close through the component tree even for nested native dialogs.
        event.stopPropagation()
        if (event.target !== event.currentTarget) return
        if (ignoredNativeCloseCountRef.current > 0) {
          ignoredNativeCloseCountRef.current -= 1
          return
        }
        if (unmountingRef.current || ref.current?.open) return
        closeRef.current()
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return
        // The browser closes the dialog; the page behind must not also act on this Escape.
        event.stopPropagation()
        if (typeof ref.current?.showModal !== 'function') {
          if (event.repeat) return
          if (escapeRef.current?.() === true) return
          onClose()
        }
      }}
    >
      <header className="sheet-head">
        <h2>{title}</h2>
        <div className="sheet-head-actions">
          {headerActions}
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭">
            <Icon name="close" />
          </button>
        </div>
      </header>
      {shown && children}
    </dialog>
  )
}

const PATHS = {
  play: <path d="M7 4.8v14.4c0 .8.9 1.3 1.6.9l11.5-7.2c.6-.4.6-1.4 0-1.8L8.6 3.9C7.9 3.5 7 4 7 4.8Z" fill="currentColor" />,
  pause: <><rect x="6" y="4.5" width="4.2" height="15" rx="1.2" fill="currentColor" /><rect x="13.8" y="4.5" width="4.2" height="15" rx="1.2" fill="currentColor" /></>,
  expand: <path d="M4.5 9V4.5H9M15 4.5h4.5V9M19.5 15v4.5H15M9 19.5H4.5V15" />,
  shrink: <path d="M9 4.5V9H4.5M19.5 9H15V4.5M15 19.5V15h4.5M4.5 15H9v4.5" />,
  chat: <path d="M5 5.5h14a1.5 1.5 0 0 1 1.5 1.5v8.5A1.5 1.5 0 0 1 19 17h-8.5L6 20.5V17H5a1.5 1.5 0 0 1-1.5-1.5V7A1.5 1.5 0 0 1 5 5.5Z" />,
  more: <><circle cx="5.5" cy="12" r="1.6" fill="currentColor" stroke="none" /><circle cx="12" cy="12" r="1.6" fill="currentColor" stroke="none" /><circle cx="18.5" cy="12" r="1.6" fill="currentColor" stroke="none" /></>,
  close: <path d="m6.5 6.5 11 11m0-11-11 11" />,
  collapseRight: <><path d="M5 12h10M11 7.5 15.5 12 11 16.5" /><path d="M19 5.5v13" /></>,
  expandLeft: <><path d="M15.5 12h-10M9.5 7.5 5 12l4.5 4.5" /><path d="M19 5.5v13" /></>,
  collapseUp: <><path d="M12 19V9M7.5 13 12 8.5 16.5 13" /><path d="M5.5 5h13" /></>,
  expandDown: <><path d="M12 8.5v10M7.5 14.5 12 19l4.5-4.5" /><path d="M5.5 5h13" /></>,
  tune: <path d="M4 7.5h9M17 7.5h3M4 16.5h3M11 16.5h9M15 5.5v4M9 14.5v4" />,
  swap: <path d="M7 8.5h11l-3-3M17 15.5H6l3 3" />,
  chevron: <path d="m7.5 10 4.5 4.5 4.5-4.5" />,
  link: <path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" />,
  back: <path d="m14.5 6-6 6 6 6" />,
  forward: <path d="m9.5 6 6 6-6 6" />,
  pip: <><rect x="3.5" y="5" width="17" height="14" rx="1.5" /><rect x="12" y="11.5" width="6.5" height="5" rx="0.8" fill="currentColor" stroke="none" /></>,
  popout: <><path d="M14 4.5h5.5V10M19.5 4.5l-7.5 7.5" /><path d="M18 13.5v4.5a1.5 1.5 0 0 1-1.5 1.5h-10A1.5 1.5 0 0 1 5 18V8a1.5 1.5 0 0 1 1.5-1.5H11" /></>,
  dockBack: <><path d="M10 19.5H4.5V14M4.5 19.5l7.5-7.5" /><path d="M6 10.5V6A1.5 1.5 0 0 1 7.5 4.5h10A1.5 1.5 0 0 1 19 6v10a1.5 1.5 0 0 1-1.5 1.5H13" /></>,
  cast: <><path d="M3.5 9V6.5A1.5 1.5 0 0 1 5 5h14a1.5 1.5 0 0 1 1.5 1.5v11A1.5 1.5 0 0 1 19 19h-4.5" /><path d="M3.5 18.5a.6.6 0 1 1 0 .01M3.5 15a4 4 0 0 1 4 4M3.5 11.5A7.5 7.5 0 0 1 11 19" /></>,
  camera: <><path d="M4.5 8h3l1.5-2.5h6L16.5 8h3a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-15a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1Z" /><circle cx="12" cy="13.2" r="3.3" /></>,
  record: <><circle cx="12" cy="12" r="8" /><circle cx="12" cy="12" r="3.6" fill="currentColor" stroke="none" /></>,
  plus: <path d="M12 5v14M5 12h14" />,
  star: <path d="m12 4.5 2.3 4.7 5.2.8-3.8 3.6.9 5.1L12 16.3l-4.6 2.4.9-5.1L4.5 10l5.2-.8L12 4.5Z" />,
  history: <><path d="M4.5 12a7.5 7.5 0 1 0 2.2-5.3L4.5 9" /><path d="M4.5 4.5V9H9M12 8v4.3l3 1.8" /></>,
  stats: <path d="M5 19.5V11M10 19.5V5M15 19.5v-6M20 19.5V8.5" />,
  refresh: <path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3L19.5 9M19.5 4.5V9H15" />,
  volume: <path d="M4.5 9.5h3l4.5-4v13l-4.5-4h-3ZM15.5 9a4 4 0 0 1 0 6M18 6.5a7.5 7.5 0 0 1 0 11" />,
  mute: <path d="M4.5 9.5h3l4.5-4v13l-4.5-4h-3ZM16 9.5l5 5m0-5-5 5" />,
  user: <><circle cx="12" cy="8.5" r="3.5" /><path d="M5 19.5c1-3.5 3.7-5 7-5s6 1.5 7 5" /></>,
  users: <><circle cx="9.2" cy="8.8" r="3.1" /><path d="M3.5 19c.8-3 3-4.3 5.7-4.3s4.9 1.3 5.7 4.3" /><circle cx="16.4" cy="9.6" r="2.4" /><path d="M16.2 14.5c2.1.2 3.8 1.4 4.3 4.1" /></>,
  // A toothed cog: the teeth are what read as 设置, so they are solid, not spokes.
  gear: <><path strokeLinejoin="round" d="M18.31 10.05 20.48 10.55 20.48 13.45 18.31 13.95 17.84 15.08 19.02 16.96 16.96 19.02 15.08 17.84 13.95 18.31 13.45 20.48 10.55 20.48 10.05 18.31 8.92 17.84 7.04 19.02 4.98 16.96 6.16 15.08 5.69 13.95 3.52 13.45 3.52 10.55 5.69 10.05 6.16 8.92 4.98 7.04 7.04 4.98 8.92 6.16 10.05 5.69 10.55 3.52 13.45 3.52 13.95 5.69 15.08 6.16 16.96 4.98 19.02 7.04 17.84 8.92Z" /><circle cx="12" cy="12" r="2.6" /></>,
  // Lucide `corner-down-left` (ISC): the key the field submits with.
  enter: <path d="M20 4v7a4 4 0 0 1-4 4H4M9 10l-5 5 5 5" />,
  trophy: <path d="M8 4.5h8v4.2a4 4 0 0 1-8 0V4.5ZM8 6H4.8a3 3 0 0 0 3.3 4M16 6h3.2a3 3 0 0 1-3.3 4M12 12.7V16M8.5 19.5h7M10 16h4v3.5h-4Z" />,
  smile: <><circle cx="12" cy="12" r="8.5" /><path d="M8.8 14.4a4.2 4.2 0 0 0 6.4 0" /><circle cx="9.2" cy="10" r="1" fill="currentColor" stroke="none" /><circle cx="14.8" cy="10" r="1" fill="currentColor" stroke="none" /></>,
  grip: <><rect x="7.5" y="4.5" width="3" height="3" rx="1.5" fill="currentColor" stroke="none" /><rect x="13.5" y="4.5" width="3" height="3" rx="1.5" fill="currentColor" stroke="none" /><rect x="7.5" y="10.5" width="3" height="3" rx="1.5" fill="currentColor" stroke="none" /><rect x="13.5" y="10.5" width="3" height="3" rx="1.5" fill="currentColor" stroke="none" /><rect x="7.5" y="16.5" width="3" height="3" rx="1.5" fill="currentColor" stroke="none" /><rect x="13.5" y="16.5" width="3" height="3" rx="1.5" fill="currentColor" stroke="none" /></>,
  arrowUp: <path d="m7.5 14 4.5-4.5 4.5 4.5" />,
  arrowDown: <path d="m7.5 10 4.5 4.5 4.5-4.5" />,
  home: <><path d="M4.5 10.5 12 4.5l7.5 6" /><path d="M6.5 9.5v9a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1v-9" /><path d="M10 19.5v-5.5h4v5.5" /></>,
  gift: <><rect x="3.5" y="8.5" width="17" height="3.5" rx="0.8" /><path d="M5 12v7a1.5 1.5 0 0 0 1.5 1.5h11A1.5 1.5 0 0 0 19 19v-7M12 8.5v12M12 8.5H8.8a2.2 2.2 0 1 1 0-4.4C11 4.1 12 8.5 12 8.5Zm0 0h3.2a2.2 2.2 0 1 0 0-4.4C13 4.1 12 8.5 12 8.5Z" /></>,
  send: <path d="M20 4 11 13M20 4l-6 16-3.2-6.8L4 10 20 4Z" />,
  pin: <g transform="rotate(42 12 12)"><path d="M9 5h6l-.8 5.4 2.3 2.1v1.5H7.5v-1.5l2.3-2.1L9 5Z" /><path d="M12 14v6.5" /></g>,
  pinFilled: <g transform="rotate(42 12 12)"><path d="M9 5h6l-.8 5.4 2.3 2.1v1.5H7.5v-1.5l2.3-2.1L9 5Z" fill="currentColor" /><path d="M12 14v6.5" /></g>,
  search: <><circle cx="11" cy="11" r="6.5" /><path d="m16 16 4.5 4.5" /></>,
  splitRight: <><rect x="3.5" y="4.5" width="17" height="15" rx="1.6" /><path d="M12 4.5v15" /></>,
  splitDown: <><rect x="3.5" y="4.5" width="17" height="15" rx="1.6" /><path d="M3.5 12h17" /></>,
  layout: <><rect x="3.5" y="4.5" width="17" height="15" rx="1.6" /><path d="M12 4.5v15M12 12h8.5" /></>,
  zap: <path d="M13 3.5 5.5 13h5.5l-1 7.5L18.5 11H13V3.5Z" />,
  check: <path d="m5 12.5 4.5 4.5L19 7.5" />,
} as const

export type IconName = keyof typeof PATHS

export function Icon({ name }: { name: IconName }): React.ReactNode {
  return (
    <svg className="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {PATHS[name]}
    </svg>
  )
}
